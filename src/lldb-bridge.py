"""Run inside LLDB's own Python interpreter, with separate control pipes."""

import json
import os
import select
import sys

import lldb

MAX_CHILDREN = 200


def file_path(spec):
    name = spec.GetFilename()
    return os.path.join(spec.GetDirectory() or "", name) if name else ""


def frame_location(frame):
    if not frame or not frame.IsValid():
        return {"file": "", "line": 0, "function": "", "address": ""}
    entry = frame.GetLineEntry()
    return {
        "file": file_path(entry.GetFileSpec()),
        "line": entry.GetLine(),
        "function": frame.GetFunctionName() or frame.GetDisplayFunctionName() or "",
        "address": hex(frame.GetPC()),
    }


def variable_data(value, include_children=False):
    error = value.GetError()
    if error.Fail():
        return {"name": value.GetName() or "", "type": value.GetTypeName() or "",
                "value": error.GetCString() or "<unavailable>", "children": []}
    count = value.GetNumChildren()
    summary = value.GetSummary()
    rendered = value.GetValue()
    return {
        "name": value.GetName() or "", "type": value.GetTypeName() or "",
        "value": summary or rendered or ("{…}" if count else ""),
        "numchild": count, "canExpand": count > 0,
        "children": [variable_data(value.GetChildAtIndex(index))
                     for index in range(min(count, MAX_CHILDREN))] if include_children else [],
    }


class DebugSession:
    def __init__(self, send):
        self.send = send
        self.debugger = lldb.debugger
        self.debugger.SetAsync(True)
        self.listener = lldb.SBListener("oicpp")
        self.target = None
        self.process = None
        self.roots = {}
        self.seen_state = None
        self.stop_id = None

    def dispatch(self, method, args):
        handlers = {
            "load": self.load, "run": self.run, "continue": self.resume,
            "next": lambda _: self.step("next"), "step": lambda _: self.step("step"),
            "finish": lambda _: self.step("finish"), "interrupt": self.interrupt,
            "addBreakpoint": self.add_breakpoint, "removeBreakpoint": self.remove_breakpoint,
            "variables": self.variables, "expand": self.expand, "stack": self.stack,
            "quit": self.quit,
        }
        return handlers[method](args)

    def load(self, args):
        error = lldb.SBError()
        self.target = self.debugger.CreateTarget(args["executable"], None, None, True, error)
        if error.Fail() or not self.target.IsValid():
            raise RuntimeError(error.GetCString() or "LLDB could not load the executable.")
        self.cwd = args["cwd"]
        self.tty = args["tty"]

    def run(self, _args):
        launch = lldb.SBLaunchInfo([])
        launch.SetListener(self.listener)
        launch.SetWorkingDirectory(self.cwd)
        # Retain ASLR, including on hosts where changing its setting is denied.
        launch.SetLaunchFlags(launch.GetLaunchFlags() & ~lldb.eLaunchFlagDisableASLR)
        for fd in (0, 1, 2):
            if not launch.AddOpenFileAction(fd, self.tty, fd == 0, fd != 0):
                raise RuntimeError("LLDB could not connect the debug terminal.")
        error = lldb.SBError()
        self.process = self.target.Launch(launch, error)
        if error.Fail() or not self.process.IsValid():
            raise RuntimeError(error.GetCString() or "LLDB could not launch the program.")

    def resume(self, _args):
        self.require_stopped()
        error = self.process.Continue()
        if error.Fail():
            raise RuntimeError(error.GetCString())
        self.roots.clear()

    def step(self, method):
        thread = self.require_stopped()
        if method == "next":
            thread.StepOver()
        elif method == "step":
            thread.StepInto()
        else:
            thread.StepOut()
        self.roots.clear()

    def interrupt(self, _args):
        if self.process and self.process.GetState() == lldb.eStateRunning:
            error = self.process.Stop()
            if error.Fail():
                raise RuntimeError(error.GetCString())

    def require_stopped(self):
        if not self.process or self.process.GetState() not in (lldb.eStateStopped, lldb.eStateCrashed):
            raise RuntimeError("The program is not stopped.")
        thread = self.process.GetSelectedThread()
        if not thread.IsValid():
            raise RuntimeError("No selected thread.")
        return thread

    def add_breakpoint(self, args):
        point = self.target.BreakpointCreateByLocation(args["file"], args["line"])
        if not point.IsValid():
            raise RuntimeError("LLDB could not create the breakpoint.")
        locations = point.GetNumLocations()
        resolved = point.GetLocationAtIndex(0).GetAddress().GetLineEntry().GetLine() if locations else None
        return {"number": point.GetID(), "pending": locations == 0, "resolvedLine": resolved}

    def remove_breakpoint(self, args):
        if not self.target.BreakpointDelete(args["number"]):
            raise RuntimeError("LLDB could not remove the breakpoint.")

    def variables(self, args):
        frame = self.require_stopped().GetFrameAtIndex(0)
        groups = {"local": {}, "global": {}, "watches": {}}
        roots = {}

        def store(scope, label, value):
            if not label or label in groups[scope]:
                return
            groups[scope][label] = variable_data(value)
            roots[(scope, label)] = value

        for scope, values in (
            ("local", frame.GetVariables(True, True, False, True)),
            ("global", frame.GetVariables(False, False, True, True)),
        ):
            for i in range(min(values.GetSize(), MAX_CHILDREN)):
                value = values.GetValueAtIndex(i)
                store(scope, value.GetName(), value)
        options = lldb.SBExpressionOptions()
        options.SetIgnoreBreakpoints(True)
        options.SetUnwindOnError(True)
        options.SetTimeoutInMicroSeconds(500_000)
        for expression in args["watches"]:
            value = frame.GetValueForVariablePath(expression)
            if not value.IsValid() or value.GetError().Fail():
                value = frame.EvaluateExpression(expression, options)
            store("watches", expression, value)

        self.roots = roots
        return groups

    def expand(self, args):
        self.require_stopped()
        scope = "watches" if args["scope"] == "watch" else args["scope"]
        value = self.roots.get((scope, args["name"]))
        if value is None:
            raise RuntimeError("The variable is no longer available.")
        for index in args["path"]:
            if not isinstance(index, int) or not 0 <= index < min(value.GetNumChildren(), MAX_CHILDREN):
                raise RuntimeError("The variable member is no longer available.")
            value = value.GetChildAtIndex(index)
        return variable_data(value, include_children=True)

    def stack(self, _args):
        thread = self.require_stopped()
        return [{**frame_location(thread.GetFrameAtIndex(i)), "level": i}
                for i in range(min(thread.GetNumFrames(), 30))]

    def observe(self):
        if not self.process or self.seen_state == lldb.eStateExited:
            return
        # Drain LLDB notifications, then read the current state so delayed
        # events from a previous resume cannot overwrite the next stop.
        event = lldb.SBEvent()
        while self.listener.GetNextEvent(event):
            pass
        state = self.process.GetState()
        if state in (lldb.eStateStopped, lldb.eStateCrashed):
            stop_id = self.process.GetStopID()
            if self.seen_state == state and self.stop_id == stop_id:
                return
            self.stop_id = stop_id
            thread = self.process.GetSelectedThread()
            stopped_reasons = (lldb.eStopReasonBreakpoint, lldb.eStopReasonPlanComplete,
                               lldb.eStopReasonSignal, lldb.eStopReasonException)
            if not thread.IsValid() or thread.GetStopReason() not in stopped_reasons:
                for index in range(self.process.GetNumThreads()):
                    candidate = self.process.GetThreadAtIndex(index)
                    if candidate.GetStopReason() in stopped_reasons:
                        thread = candidate
                        self.process.SetSelectedThread(thread)
                        break
            reasons = {lldb.eStopReasonBreakpoint: "breakpoint-hit",
                       lldb.eStopReasonPlanComplete: "end-stepping-range",
                       lldb.eStopReasonSignal: "signal-received",
                       lldb.eStopReasonException: "signal-received"}
            location = frame_location(thread.GetFrameAtIndex(0))
            self.roots.clear()
            self.send({"event": "stopped", "body": {
                **location, "frame": location, "reason": reasons.get(thread.GetStopReason(), "paused"),
            }})
        elif state in (lldb.eStateExited, lldb.eStateDetached, lldb.eStateInvalid):
            self.send({"event": "program-exited", "body": {"exitCode": self.process.GetExitStatus()}})
            state = lldb.eStateExited
        self.seen_state = state

    def quit(self, _args=None):
        if self.process and self.process.IsAlive():
            self.process.Kill()


def serve():
    for fd in (3, 4):
        os.set_inheritable(fd, False)
    with os.fdopen(3, "rb", buffering=0) as requests, os.fdopen(4, "w", encoding="utf-8") as replies:
        def send(payload):
            replies.write(json.dumps(payload) + "\n")
            replies.flush()

        session = DebugSession(send)
        buffer = bytearray()
        send({"event": "ready"})
        try:
            while True:
                session.observe()
                if not select.select([requests], [], [], 0.03)[0]:
                    continue
                chunk = requests.read(65536)
                if not chunk:
                    return
                buffer.extend(chunk)
                while b"\n" in buffer:
                    line, _, buffer = buffer.partition(b"\n")
                    request = json.loads(line)
                    try:
                        result = session.dispatch(request["method"], request["args"])
                        send({"id": request["id"], "result": result})
                    except Exception as error:
                        send({"id": request["id"], "error": str(error)})
                    if request["method"] == "quit":
                        return
        finally:
            session.quit()


if __name__ == "__main__":
    serve()

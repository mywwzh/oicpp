export default class DialogManager {
    currentDialog: { resolve: (value: unknown) => void; reject: (reason?: unknown) => void } | null;
    _keydownHandler: ((e: KeyboardEvent) => void) | null;
    constructor() {
        this.currentDialog = null;
        this._keydownHandler = null;
        this.createDialogContainer();
    }

    createDialogContainer() {
        const overlay = document.createElement('div');
        overlay.className = 'dialog-overlay';
        overlay.id = 'dialog-overlay';
        overlay.style.display = 'none';
        overlay.dataset.closeOnBackdrop = '0';

        const dialog = document.createElement('div');
        dialog.className = 'dialog-container';
        dialog.id = 'dialog-container';

        overlay.appendChild(dialog as Node);
        document.body.appendChild(overlay as Node);

        overlay.addEventListener('click', (e) => {
            try {
                if (e.target !== overlay) return;
                if (overlay.dataset?.closeOnBackdrop !== '1') return;
                this.hideDialog();
            } catch (_) {
            }
        });
    }

    resetDialogState() {
        const overlay = document.getElementById('dialog-overlay') as HTMLElement;
        const container = document.getElementById('dialog-container') as HTMLElement;
        if (overlay) {
            overlay.dataset.closeOnBackdrop = '0';
        }
        if (container) {
            container.classList.remove('newyear-container');
        }
    }

    attachEscapeToClose() {
        try {
            if (this._keydownHandler) {
                document.removeEventListener('keydown', this._keydownHandler, true);
                this._keydownHandler = null;
            }
            this._keydownHandler = (e: KeyboardEvent) => {
                try {
                    if (e.key === 'Escape') {
                        e.preventDefault();
                        this.hideDialog();
                    }
                } catch (_) {
                }
            };
            document.addEventListener('keydown', this._keydownHandler, true);
        } catch (_) {
        }
    }

    showInputDialog(title: string, defaultValue = '', placeholder = '', options: { selectStart?: number; selectEnd?: number } = {}): Promise<string | boolean | null> {
        return new Promise((resolve, reject) => {
            this.resetDialogState();
            const overlay = document.getElementById('dialog-overlay') as HTMLElement;
            const container = document.getElementById('dialog-container') as HTMLElement;
            const safeTitle = this.escapeHtml(String(title ?? ''));
            const safePlaceholder = this.escapeAttribute(String(placeholder ?? ''));

            container.innerHTML = `
                <div class="dialog-header">
                    <h3>${safeTitle}</h3>
                    <button class="dialog-close" onclick="dialogManager.hideDialog()">&times;</button>
                </div>
                <div class="dialog-body">
                    <input type="text" id="dialog-input" placeholder="${safePlaceholder}" value="" spellcheck="false" autocapitalize="none" autocomplete="off" autocorrect="off" />
                </div>
                <div class="dialog-footer">
                    <button class="dialog-btn dialog-btn-cancel" onclick="dialogManager.hideDialog()">${window.i18n ? window.i18n.t('dialog.cancel') : '取消'}</button>
                    <button class="dialog-btn dialog-btn-confirm" onclick="dialogManager.confirmDialog()">${window.i18n ? window.i18n.t('dialog.ok') : '确定'}</button>
                </div>
            `;

            overlay.style.display = 'flex';

            const input = document.getElementById('dialog-input') as HTMLInputElement;
            if (input) {
                input.value = String(defaultValue ?? '');
            }

            setTimeout(() => {
                if (input) {
                    input.focus();
                    const start = Number.isFinite(options.selectStart as number) ? options.selectStart as number : null;
                    const end = Number.isFinite(options.selectEnd as number) ? options.selectEnd as number : null;
                    if (start !== null && end !== null && end >= start) {
                        input.setSelectionRange(start, end);
                    } else {
                        input.select();
                    }
                }
            }, 50);

            if (input) {
                input.addEventListener('keydown', (e) => {
                    e.stopPropagation();

                    if (e.key === 'Enter') {
                        e.preventDefault();
                        this.confirmDialog();
                    } else if (e.key === 'Escape') {
                        e.preventDefault();
                        this.hideDialog();
                    }
                });
            }

            overlay.addEventListener('keydown', (e) => {
                e.stopPropagation();
            });

            this.currentDialog = {
                resolve: resolve as (value: unknown) => void,
                reject: reject
            };
        });
    }

    showConfirmDialog(title: string, message: string) {
        return new Promise((resolve, reject) => {
            this.resetDialogState();
            const overlay = document.getElementById('dialog-overlay') as HTMLElement;
            const container = document.getElementById('dialog-container') as HTMLElement;
            container.innerHTML = `
                <div class="dialog-header">
                    <h3>${this.escapeHtml(String(title ?? ''))}</h3>
                    <button class="dialog-close" onclick="dialogManager.hideDialog()">&times;</button>
                </div>
                <div class="dialog-body">
                    <p>${this.formatMessage(message)}</p>
                </div>
                <div class="dialog-footer">
                    <button class="dialog-btn dialog-btn-cancel" onclick="dialogManager.cancelDialog()">${window.i18n ? window.i18n.t('dialog.cancel') : '取消'}</button>
                    <button class="dialog-btn dialog-btn-confirm" onclick="dialogManager.confirmDialog()">${window.i18n ? window.i18n.t('dialog.ok') : '确定'}</button>
                </div>
            `;

            overlay.style.display = 'flex';

            this.currentDialog = {
                resolve: resolve as (value: unknown) => void,
                reject: reject
            };
        });
    }

    showActionDialog(title: string, message: string, actions: { id: string; label: string; className?: string }[] = []) {
        return new Promise((resolve, reject) => {
            this.resetDialogState();
            const overlay = document.getElementById('dialog-overlay') as HTMLElement;
            const container = document.getElementById('dialog-container') as HTMLElement;
            const buttonsHtml = (actions || []).map((action) => {
                const safeId = this.escapeHtml(String(action.id ?? ''));
                const safeLabel = this.escapeHtml(String(action.label ?? ''));
                const className = action.className ? ` ${this.escapeHtml(action.className)}` : '';
                return `<button class="dialog-btn${className}" data-action="${safeId}" onclick="dialogManager.actionDialog('${safeId}')">${safeLabel}</button>`;
            }).join('');

            container.innerHTML = `
                <div class="dialog-header">
                    <h3>${this.escapeHtml(String(title ?? ''))}</h3>
                    <button class="dialog-close" onclick="dialogManager.hideDialog()">&times;</button>
                </div>
                <div class="dialog-body">
                    <p>${this.formatMessage(message)}</p>
                </div>
                <div class="dialog-footer">
                    ${buttonsHtml}
                </div>
            `;

            overlay.style.display = 'flex';

            this.currentDialog = {
                resolve: resolve as (value: unknown) => void,
                reject: reject
            };
        });
    }

    showNewYearGreeting(now = new Date()) {
        return new Promise((resolve) => {
            this.resetDialogState();

            const overlay = document.getElementById('dialog-overlay') as HTMLElement;
            const container = document.getElementById('dialog-container') as HTMLElement;
            if (!overlay || !container) {
                resolve(false);
                return;
            }

            const isTestDate = (now instanceof Date) && (now.getMonth() === 11) && (now.getDate() === 21);
            const displayYear = isTestDate ? (now.getFullYear() + 1) : now.getFullYear();

            overlay.dataset.closeOnBackdrop = '1';
            container.classList.add('newyear-container');

            const safeYear = this.escapeHtml(String(displayYear));
            container.innerHTML = `
                <div class="dialog-header newyear-header">
                    <h3>${window.i18n ? window.i18n.t('festival.newYearTitle') : '新年快乐'}</h3>
                    <button class="dialog-close" onclick="dialogManager.hideDialog()" aria-label="${window.i18n ? window.i18n.t('dialog.close') : '关闭'}">&times;</button>
                </div>
                <div class="newyear-body">
                    <div class="newyear-hero">
                        <div class="newyear-badge" aria-hidden="true" data-ui-icon="sparkle"></div>
                        <div>
                            <p class="newyear-title">${window.i18n ? window.i18n.t('festival.newYearHeading', { year: safeYear }) : '欢迎来到 ' + safeYear}</p>
                            <div class="newyear-subtitle">${window.i18n ? window.i18n.t('festival.newYearSubtitle') : '愿你：灵感常在，思路清晰，提交一次就 AC。'}</div>
                        </div>
                    </div>
                    <div class="newyear-wishes">
                        <p>${window.i18n ? window.i18n.t('festival.newYearMessage') : '新的一年，继续把热爱写进每一行代码。'}</p>
                        <p class="muted">${window.i18n ? window.i18n.t('dialog.hint') : '提示：点击空白处或按 Esc 也可关闭。'}</p>
                    </div>
                </div>
                <div class="newyear-footer">
                    <button class="dialog-btn dialog-btn-primary" onclick="dialogManager.confirmDialog()">${window.i18n ? window.i18n.t('festival.newYearButton') : '开启新一年'}</button>
                </div>
            `;

            if (window.uiIcons && typeof window.uiIcons.hydrate === 'function') {
                window.uiIcons.hydrate(container as HTMLElement);
            }

            overlay.style.display = 'flex';
            this.attachEscapeToClose();

            this.currentDialog = {
                resolve: resolve as (value: unknown) => void,
                reject: () => {}
            };
        });
    }

    showSpringFestivalGreeting(now = new Date()) {
        return new Promise((resolve) => {
            this.resetDialogState();

            const overlay = document.getElementById('dialog-overlay') as HTMLElement;
            const container = document.getElementById('dialog-container') as HTMLElement;
            if (!overlay || !container) {
                resolve(false);
                return;
            }

            const displayYear = (now instanceof Date) ? now.getFullYear() : new Date().getFullYear();
            const safeYear = this.escapeHtml(String(displayYear));

            overlay.dataset.closeOnBackdrop = '1';
            container.classList.add('newyear-container');

            container.innerHTML = `
                <div class="dialog-header newyear-header">
                    <h3>${window.i18n ? window.i18n.t('festival.springFestivalTitle') : '春节快乐'}</h3>
                    <button class="dialog-close" onclick="dialogManager.hideDialog()" aria-label="${window.i18n ? window.i18n.t('dialog.close') : '关闭'}">&times;</button>
                </div>
                <div class="newyear-body">
                    <div class="newyear-hero">
                        <div class="newyear-badge" aria-hidden="true" data-ui-icon="sparkle"></div>
                        <div>
                            <p class="newyear-title">${window.i18n ? window.i18n.t('festival.springFestivalHeading', { year: safeYear }) : safeYear + '，恭喜发财'}</p>
                            <div class="newyear-subtitle">${window.i18n ? window.i18n.t('festival.springFestivalSubtitle') : '愿你：思路清晰，调试顺利，提交一次就 AC。'}</div>
                        </div>
                    </div>
                    <div class="newyear-wishes">
                        <p>${window.i18n ? window.i18n.t('festival.springFestivalMessage') : '新春快乐，写题愉快。'}</p>
                        <p class="muted">${window.i18n ? window.i18n.t('dialog.hint') : '提示：点击空白处或按 Esc 也可关闭。'}</p>
                    </div>
                </div>
                <div class="newyear-footer">
                    <button class="dialog-btn dialog-btn-primary" onclick="dialogManager.confirmDialog()">${window.i18n ? window.i18n.t('festival.springFestivalButton') : '开工！'}</button>
                </div>
            `;

            if (window.uiIcons && typeof window.uiIcons.hydrate === 'function') {
                window.uiIcons.hydrate(container as HTMLElement);
            }

            overlay.style.display = 'flex';
            this.attachEscapeToClose();

            this.currentDialog = {
                resolve: resolve as (value: unknown) => void,
                reject: () => {}
            };
        });
    }

    confirmDialog() {
        if (!this.currentDialog) return;

        const input = document.getElementById('dialog-input') as HTMLInputElement;
        const result = input ? input.value : true;

        this.currentDialog.resolve(result);
        this.hideDialog();
    }

    cancelDialog() {
        if (!this.currentDialog) return;

        this.currentDialog.resolve(null);
        this.hideDialog();
    }

    actionDialog(actionId: string) {
        if (!this.currentDialog) return;
        this.currentDialog.resolve(actionId);
        this.hideDialog();
    }

    hideDialog() {
        const overlay = document.getElementById('dialog-overlay') as HTMLElement;
        const pending = this.currentDialog;
        this.currentDialog = null;
        try {
            if (pending && typeof pending.resolve === 'function') {
                pending.resolve(null);
            }
        } catch (_) {
        }
        if (overlay) {
            overlay.style.display = 'none';
        }
        this.resetDialogState();
        try {
            if (this._keydownHandler) {
                document.removeEventListener('keydown', this._keydownHandler, true);
                this._keydownHandler = null;
            }
        } catch (_) {
        }
    }

    showGotoLineDialog() {
        return this.showInputDialog(
            window.i18n ? window.i18n.t('dialog.gotoLine') : '跳转到行号',
            '1',
            window.i18n ? window.i18n.t('dialog.gotoLinePlaceholder') : '请输入行号'
        );
    }

    showNewFileDialog(errorMessage = '', defaultName = 'untitled.cpp') {
        const errorTitle = window.i18n ? window.i18n.t('dialog.newFileDialogErrorTitle') : '新建文件 - 错误';
        const title = errorMessage ? errorTitle : (window.i18n ? window.i18n.t('dialog.newFileDialogTitle') : '新建文件');
        const placeholder = errorMessage
            ? (window.i18n ? window.i18n.t('dialog.newFileDialogError', { msg: errorMessage }) : `错误: ${errorMessage}\n请输入文件名（如：main.cpp, test.py, data.txt）`)
            : (window.i18n ? window.i18n.t('dialog.newFileDialogPlaceholder') : '请输入文件名（如：main.cpp, test.py, data.txt）');
        const initial = defaultName && typeof defaultName === 'string' ? defaultName : 'untitled.cpp';
        return this.showInputDialog(title, initial, placeholder);
    }

    showNewFolderDialog() {
        return this.showInputDialog(
            window.i18n ? window.i18n.t('dialog.newFolderDialogTitle') : '新建文件夹',
            'new-folder',
            window.i18n ? window.i18n.t('dialog.newFolderDialogPlaceholder') : '请输入文件夹名'
        );
    }

    escapeAttribute(text: unknown) {
        return (this.escapeHtml as (s: string) => string)(String((text as string | null | undefined) ?? ''))
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    // 对消息做 HTML 转义，但允许调用方使用 \n 换行（以及历史遗留的 <br>）。
    formatMessage(message: unknown) {
        return (this.escapeHtml as (s: string) => string)(String((message as string | null | undefined) ?? ''))
            .replace(/&lt;br\s*\/?&gt;/gi, '<br>')
            .replace(/\r?\n/g, '<br>');
    }

    showError(message: string) {
        this.resetDialogState();
        try { logError('[DialogShowError]', { message: String(message) }); } catch (_) { }
        try { logWarn('[DialogShowErrorSuppressed]', String(message)); } catch (_) { }
    }

    escapeHtml(text: string) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }
}

let dialogManager: DialogManager;
document.addEventListener('DOMContentLoaded', () => {
    dialogManager = new DialogManager();
    if (typeof window !== 'undefined') {
        window.dialogManager = dialogManager;
    }

});

const assert = require('node:assert/strict');

global.window = {};
require('../src/renderer/js/formatters/cppFormatter.js');
const format = window.cppFormatter.format;

const cases = [
    ['if(i==-1) break;', 'if (i == -1) break;'],
    ['if(i  ==   - 1) break;', 'if (i == -1) break;'],
    ["a[p].c[pos] !=  'P'", "a[p].c[pos] != 'P'"],
    ["a[p].c[pos]!=\t'P'", "a[p].c[pos] != 'P'"],
    ['if(a==+2)', 'if (a == +2)'],
    ['x= &y;', 'x = &y;'],
    ['x= *p;', 'x = *p;'],
    ['x=b- -c;', 'x = b - -c;'],
    ['x=b+ +c;', 'x = b + +c;'],
    ['x= - - a;', 'x = - -a;'],
    ['x=a / *p;', 'x = a / *p;'],
    ['a++-b;', 'a++ - b;'],
    ['return - 1;', 'return -1;'],
    ['value-1;', 'value - 1;'],
    ['auto x=1e-3;', 'auto x = 1e-3;'],
    ['auto x=0x1p-2;', 'auto x = 0x1p-2;'],
    ['x = "a  b ==-1";', 'x = "a  b ==-1";'],
    ['if(i==-1) // keep  spaces', 'if (i == -1) // keep  spaces']
];

for (const [input, expected] of cases) {
    const result = format(input);
    assert.equal(result, expected, input);
    assert.equal(format(result), expected, `Repeated formatting: ${input}`);
}

console.log(`Passed ${cases.length} C++ formatter regression cases.`);

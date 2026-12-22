import assert from 'node:assert/strict';
import {tracebackFrames} from '../webapps/better-notebooks/features/execution/debugging.js';

const frames = tracebackFrames([
  '\x1b[32mCell In[12], line 7\x1b[0m',
  'Cell In[8], line 2, in transform(frame)',
  'File /lib/pandas.py:55, in get_loc(self, key)',
  '  File "<ipython-input-5-abcd>", line 1, in <module>',
]);
assert.deepEqual(frames.map(({order,line}) => [order,line]),[[12,7],[8,2],[undefined,55],[5,1]]);
assert.deepEqual(tracebackFrames([]),[]);
console.log('Structured traceback parsing passed.');

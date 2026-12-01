import test from 'node:test';
import assert from 'node:assert/strict';
import { buildJsonTree } from '../src/toolbox/tree-model.ts';
test('JSON tree distinguishes arrays and objects and copies exact field text without executing markup',()=>{
 const root=buildJsonTree('{"a/b":["<img src=x>",1],"quoted":"a\\nb"}');
 assert.equal(root.kind,'object');assert.equal(root.children[0].path,'/a~1b');
 assert.equal(root.children[0].children[0].copyValue,'"<img src=x>"');
 assert.equal(root.children[1].copyProperty,'"quoted": "a\\nb"');
 assert.equal(root.children[0].children[1].copyProperty,undefined);
});
test('JSON tree rejects excessive breadth, depth and source size instead of creating huge DOM trees',()=>{
 assert.throws(()=>buildJsonTree(JSON.stringify(Array.from({length:2001},(_,i)=>i))),/节点/);
 let deep:unknown=0;for(let i=0;i<41;i++)deep={child:deep};assert.throws(()=>buildJsonTree(JSON.stringify(deep)),/深度/);
 const oversized=JSON.stringify('x'.repeat(65536));assert.throws(()=>buildJsonTree(oversized),/大小/);
});

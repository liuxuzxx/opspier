import assert from 'node:assert/strict';
import test from 'node:test';
import {emptyRegistryProxy, filterImages, readRegistryProxy, type LocalImage} from '../src/image-model.ts';

const rows: LocalImage[] = [
  {reference:'registry.example/platform/api:Prod-2', repository:'registry.example/platform/api',
    tag:'Prod-2', id:'sha256:123abcd', digest:'sha256:09eef', size:'42MB'},
  {reference:'busybox:latest', repository:'busybox', tag:'latest', id:'sha256:98ab',
    digest:'', size:'1MB'},
];

test('local image search combines case-insensitive name, tag, ID and digest fragments', () => {
  assert.deepEqual(filterImages(rows,' PLATFORM prod 123 '),[rows[0]]);
  assert.deepEqual(filterImages(rows,'09EEF'),[rows[0]]);
  assert.deepEqual(filterImages(rows,'busy 98AB'),[rows[1]]);
  assert.deepEqual(filterImages(rows,'prod busy'),[]);
  assert.equal(filterImages(rows,' '),rows);
});

test('proxy settings remain usable if old storage is missing or malformed', () => {
  for (const value of [null, '{', 'null', '{"httpProxy":12}']) {
    assert.deepEqual(readRegistryProxy({getItem:()=>value}),emptyRegistryProxy);
  }
  assert.deepEqual(readRegistryProxy({getItem:()=> '{"httpProxy":"http://proxy.example:8888","noProxy":"localhost"}'}),
    {httpProxy:'http://proxy.example:8888',httpsProxy:'',noProxy:'localhost'});
});

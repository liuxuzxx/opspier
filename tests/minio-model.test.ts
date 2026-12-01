import test from 'node:test';
import assert from 'node:assert/strict';
import * as minio from '../src/minio-model.ts';
import {minioScopeKey,uploadFileName,formatObjectSize,initialMinioValues} from '../src/minio-model.ts';

test('upload file names preserve Unicode and distinguish Unix and Windows path separators',()=>{
 assert.equal(uploadFileName('/home/fixture/中文 report.txt'),'中文 report.txt');assert.equal(uploadFileName('/chosen/a\\b.txt'),'a\\b.txt');assert.equal(uploadFileName('C:\\files\\report.txt'),'report.txt');
 assert.throws(()=>uploadFileName('/home/folder/'));assert.throws(()=>uploadFileName('/home/folder/..'));
});
test('breadcrumbs keep exact S3 prefixes and include the bucket list',()=>{
 assert.deepEqual(minio.minioBreadcrumbs('',''),[{label:'存储桶',bucket:'',prefix:''}]);
 assert.deepEqual(minio.minioBreadcrumbs('photos','中文//2026/partial'),[
  {label:'存储桶',bucket:'',prefix:''},
  {label:'photos',bucket:'photos',prefix:''},
  {label:'中文',bucket:'photos',prefix:'中文/'},
  {label:'（空目录名）',bucket:'photos',prefix:'中文//'},
  {label:'2026',bucket:'photos',prefix:'中文//2026/'},
  {label:'partial',bucket:'photos',prefix:'中文//2026/partial'},
 ]);
});
test('directory scope distinguishes bucket and exact prefix',()=>{
 assert.notEqual(minioScopeKey('ab','c'),minioScopeKey('a','bc'));assert.notEqual(minioScopeKey('a','x'),minioScopeKey('a','x/'));
 assert.equal(formatObjectSize(0),'0 B');assert.equal(formatObjectSize(1024),'1.0 KiB');
});
test('new MinIO connection defaults are usable without exposing saved keys',()=>{
 const fresh=initialMinioValues(null);assert.equal(fresh.endpoint,'http://localhost:9000');assert.equal(fresh.region,'us-east-1');assert.equal(fresh.bucket,'');
 const saved=initialMinioValues({name:'objects',settings:{driver:'minio',endpoint:'https://objects.example.test',region:'eu-west-1',bucket:'photos'}});
 assert.equal(saved.endpoint,'https://objects.example.test');assert.equal(saved.region,'eu-west-1');assert.equal(saved.bucket,'photos');assert.equal(saved.accessKey,'');assert.equal(saved.secretKey,'');
});

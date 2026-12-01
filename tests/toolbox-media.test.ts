import test from 'node:test';
import assert from 'node:assert/strict';
import { fileDataUrl,decodeFileDataUrl,rasterMime,qrPayload } from '../src/toolbox/media-model.ts';
test('file Base64 retains media type and byte-for-byte content with a bounded decode',()=>{
 assert.equal(fileDataUrl(new Uint8Array([0,255,1]),'application/octet-stream'),'data:application/octet-stream;base64,AP8B');
 assert.deepEqual(Array.from(decodeFileDataUrl('data:text/plain;base64,aGk=').bytes),[104,105]);
 assert.throws(()=>decodeFileDataUrl('data:text/html,<script>bad</script>'));
 assert.throws(()=>decodeFileDataUrl('A'.repeat(17*1024*1024)));
});
test('image inputs require raster magic bytes and never accept SVG or disguised active content',()=>{
 assert.equal(rasterMime(new Uint8Array([137,80,78,71,13,10,26,10])),'image/png');
 assert.equal(rasterMime(new Uint8Array([255,216,255,224])),'image/jpeg');
 assert.throws(()=>rasterMime(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')));
});
test('QR limits use UTF8 bytes rather than UTF16 length and do not visit URLs',()=>{
 assert.equal(qrPayload('https://example.invalid/'),'https://example.invalid/');
 assert.throws(()=>qrPayload('中'.repeat(601)));
});
test('raster size preflight blocks oversized decoded allocations before browser image decoding',async()=>{
 const {rasterDimensions}=await import('../src/toolbox/media-model.ts');
 const bytes=new Uint8Array(24);bytes.set([137,80,78,71,13,10,26,10]);const view=new DataView(bytes.buffer);view.setUint32(16,100000);view.setUint32(20,100000);
 assert.throws(()=>rasterDimensions(bytes),/像素|尺寸/);
 view.setUint32(16,320);view.setUint32(20,240);assert.deepEqual(rasterDimensions(bytes),{width:320,height:240,mime:'image/png'});
 assert.throws(()=>rasterDimensions(new Uint8Array([255,216,255,224,0,16])),/不完整|截断/);
 const webp=new Uint8Array(30);webp.set(new TextEncoder().encode('RIFF'),0);webp.set(new TextEncoder().encode('WEBPVP8X'),8);webp[24]=9;webp[27]=19;
 assert.deepEqual(rasterDimensions(webp),{width:10,height:20,mime:'image/webp'});
});

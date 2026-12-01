import { bytesToBase64,base64ToBytes } from './engine.ts';
export const MAX_FILE=8*1024*1024;
export function fileDataUrl(bytes:Uint8Array,mime:string):string{if(bytes.length>MAX_FILE)throw new Error('文件不能超过8MiB');if(!/^[\w.+-]+\/[\w.+-]+$/.test(mime))mime='application/octet-stream';return `data:${mime};base64,${bytesToBase64(bytes)}`;}
export function decodeFileDataUrl(input:string):{bytes:Uint8Array;mime:string}{if(input.length>12*1024*1024)throw new Error('Base64输入不能超过12MiB');const match=input.match(/^data:([\w.+-]+\/[\w.+-]+);base64,([\s\S]*)$/);const bytes=base64ToBytes(match?match[2]:input);if(bytes.length>MAX_FILE)throw new Error('文件不能超过8MiB');return {bytes,mime:match?.[1]||'application/octet-stream'};}
export function rasterMime(bytes:Uint8Array):string{
 if(bytes.length>=8&&[137,80,78,71,13,10,26,10].every((x,i)=>bytes[i]===x))return 'image/png';
 if(bytes.length>=3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'image/jpeg';
 if(bytes.length>=12&&String.fromCharCode(...bytes.subarray(0,4))==='RIFF'&&String.fromCharCode(...bytes.subarray(8,12))==='WEBP')return 'image/webp';
 throw new Error('仅支持经文件头校验的 PNG、JPEG、WebP；不接受SVG等主动内容');
}
export function qrPayload(input:string):string{if(!input)throw new Error('请输入二维码内容');if(new TextEncoder().encode(input).length>1800)throw new Error('二维码内容超过1800 UTF8字节；请缩短文本或选择更小图片');return input;}
export function rasterDimensions(bytes:Uint8Array):{width:number;height:number;mime:string}{
 const mime=rasterMime(bytes);const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let width=0,height=0;
 const need=(length:number)=>{if(bytes.length<length)throw new Error('图片头不完整或文件截断');};
 if(mime==='image/png'){need(24);width=view.getUint32(16);height=view.getUint32(20);}
 else if(mime==='image/jpeg'){
  let offset=2;while(offset<bytes.length){if(bytes[offset++]!==255)throw new Error('JPEG头格式无效');while(bytes[offset]===255)offset++;need(offset+1);const marker=bytes[offset++];
   if(marker===0xd9||marker===0xda)break;if(marker===0xd8||marker===0x01||(marker>=0xd0&&marker<=0xd7))continue;
   need(offset+2);const length=view.getUint16(offset);if(length<2)throw new Error('JPEG分段长度无效');need(offset+length);
   if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)){if(length<8)throw new Error('JPEG尺寸分段不完整');height=view.getUint16(offset+3);width=view.getUint16(offset+5);break;}offset+=length;
  }
 }else{
  need(20);const chunk=String.fromCharCode(...bytes.subarray(12,16));
  if(chunk==='VP8X'){need(30);width=1+bytes[24]+bytes[25]*256+bytes[26]*65536;height=1+bytes[27]+bytes[28]*256+bytes[29]*65536;}
  else if(chunk==='VP8 '){need(30);if(bytes[23]!==0x9d||bytes[24]!==0x01||bytes[25]!==0x2a)throw new Error('WebP帧标记无效');width=view.getUint16(26,true)&0x3fff;height=view.getUint16(28,true)&0x3fff;}
  else if(chunk==='VP8L'){need(25);if(bytes[20]!==0x2f)throw new Error('WebP无损标记无效');width=1+((bytes[21]|bytes[22]<<8)&0x3fff);height=1+((bytes[22]>>6|bytes[23]<<2|bytes[24]<<10)&0x3fff);}
 }
 if(!width||!height)throw new Error('无法在解码前确定图片尺寸');if(width>32768||height>32768||width*height>32_000_000)throw new Error('图片尺寸或像素过大：单边上限32768，像素上限3200万');return {width,height,mime};
}

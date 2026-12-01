import CryptoJS from 'crypto-js';
import { format as formatSql } from 'sql-formatter';
import { diffLines, diffJson } from 'diff';
import { DateTime } from 'luxon';
import { CronExpressionParser } from 'cron-parser';
import UAParser from 'ua-parser-js';
import * as he from 'he';
import { pretty,checkSize,readJson,parseData,writeData,formatXml,flatten,unflatten,csv,convertConfig,convertForm,jsonPath,validateSchema } from './data.ts';
import { curlCode } from './curl.ts';
import { formatMarkdown } from './markdown-format.ts';
export type ToolOptions=Record<string,string>;
function integer(value:string|undefined,fallback:number,min:number,max:number){const n=value===undefined?fallback:Number(value);if(!Number.isInteger(n)||n<min||n>max)throw new Error(`数值范围为 ${min}–${max}`);return n;}
export function bytesToBase64(bytes:Uint8Array){let text='';for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(text);}
export function base64ToBytes(input:string){const clean=input.replace(/\s/g,'');if(!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(clean))throw new Error('Base64 格式无效（需要标准填充）');return Uint8Array.from(atob(clean),x=>x.charCodeAt(0));}
const base64Url=(input:string)=>bytesToBase64(new TextEncoder().encode(input)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
function fromBase64Url(input:string){if(!/^[\w-]*$/.test(input))throw new Error('Base64URL 无效');return new TextDecoder('utf-8',{fatal:true}).decode(base64ToBytes(input.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-input.length%4)%4)));}
function jwt(input:string,secret:string,options:ToolOptions){
 if(options.action==='sign'){
  if(!secret)throw new Error('请输入 HS256 密钥（仅保留在内存）');const payload=readJson(input);const header=readJson(options.header||'{"alg":"HS256","typ":"JWT"}') as Record<string,unknown>;
  if(!header||typeof header!=='object'||header.alg!=='HS256')throw new Error('生成仅支持 HS256');if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new Error('JWT Payload 必须是对象');
  const text=base64Url(JSON.stringify(header))+'.'+base64Url(JSON.stringify(payload));const signature=CryptoJS.HmacSHA256(text,secret).toString(CryptoJS.enc.Base64url);return text+'.'+signature;
 }
 const parts=input.trim().split('.');if(parts.length!==3)throw new Error('JWT 应有三段');const header=readJson(fromBase64Url(parts[0])) as Record<string,unknown>;const payload=readJson(fromBase64Url(parts[1])) as Record<string,unknown>;
 if(!header||typeof header!=='object'||Array.isArray(header)||!payload||typeof payload!=='object'||Array.isArray(payload))throw new Error('JWT Header/Payload 必须是对象');
 if(options.action==='verify'){
  if(header.alg!=='HS256'||!secret)throw new Error('校验仅支持 HS256 且需要密钥');const calculated=CryptoJS.HmacSHA256(parts[0]+'.'+parts[1],secret).toString(CryptoJS.enc.Base64url);
  let diff=calculated.length^parts[2].length;for(let i=0;i<calculated.length;i++)diff|=calculated.charCodeAt(i)^(parts[2].charCodeAt(i)||0);
  return pretty({header,payload,signatureValid:diff===0,expired:typeof payload.exp==='number'?payload.exp*1000<=Date.now():null,note:'仅校验签名；实际认证仍需检查 issuer、audience、exp、nbf 等策略'});
 }
 return pretty({header,payload,signature:parts[2],note:'解析不验证签名或可信性'});
}
function codec(input:string,options:ToolOptions){const encode=options.action!=='decode';
 switch(options.format||'base64'){
  case 'base64':return encode?bytesToBase64(new TextEncoder().encode(input)):new TextDecoder('utf-8',{fatal:true}).decode(base64ToBytes(input));
  case 'url':return encode?encodeURIComponent(input):decodeURIComponent(input);
  case 'html':return encode?he.encode(input,{useNamedReferences:true}):he.decode(input,{strict:true});
  case 'unicode':if(encode)return Array.from(input).map(c=>c.codePointAt(0)!>0xffff?Array.from({length:c.length},(_,i)=>'\\u'+c.charCodeAt(i).toString(16).padStart(4,'0')).join(''):'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')).join('');return input.replace(/\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})/g,(_,point,unit)=>point?String.fromCodePoint(parseInt(point,16)):String.fromCharCode(parseInt(unit,16)));
  default:throw new Error('未知编码类型');
 }
}
function date(input:string,timezone='UTC'){
 if(!DateTime.now().setZone(timezone).isValid)throw new Error('无效 IANA 时区');
 let value:DateTime;if(/^-?\d+(?:\.\d+)?$/.test(input.trim())){const n=Number(input);value=DateTime.fromMillis(input.replace(/^-/, '').split('.')[0].length<=10?n*1000:n,{zone:timezone});}
 else value=DateTime.fromISO(input,{zone:timezone,setZone:true});if(!value.isValid)throw new Error('无效日期，请使用 ISO 8601 或秒/毫秒时间戳');return value;
}
function time(input:string,secondary:string,o:ToolOptions){const timezone=o.timezone||'UTC';const value=date(input,timezone);
 if(o.action==='diff'){const end=date(secondary,timezone);const ms=end.toMillis()-value.toMillis();return pretty({milliseconds:ms,seconds:ms/1000,minutes:ms/60000,hours:ms/3600000,days:ms/86400000});}
 const result=o.action==='add'?value.plus({days:Number(o.days||0),hours:Number(o.hours||0),minutes:Number(o.minutes||0)}):value;
 if(!result.isValid)throw new Error('日期计算无效');return pretty({milliseconds:result.toMillis(),seconds:Math.floor(result.toSeconds()),utc:result.toUTC().toISO(),zoned:result.setZone(timezone).toISO(),timezone});
}
function randomIndex(max:number){const value=new Uint32Array(1);const limit=Math.floor(0x100000000/max)*max;do{crypto.getRandomValues(value);}while(value[0]>=limit);return value[0]%max;}
const CROCKFORD='0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function random(o:ToolOptions){const count=integer(o.count,1,1,100);const length=integer(o.length,32,1,4096);const alphabet=Array.from(o.alphabet||'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*_-+=');if(alphabet.length<2||alphabet.length>1000)throw new Error('字符集需要 2–1000 个字符');
 return Array.from({length:count},()=>{
  if(o.kind==='ulid'){let stamp=BigInt(Date.now());let prefix='';for(let i=0;i<10;i++){prefix=CROCKFORD[Number(stamp%32n)]+prefix;stamp/=32n;}return prefix+Array.from({length:16},()=>CROCKFORD[randomIndex(32)]).join('');}
  return Array.from({length},()=>alphabet[randomIndex(alphabet.length)]).join('');
 }).join('\n');
}
function bases(input:string,o:ToolOptions){const base=integer(o.base,10,2,36);let value=0n;const sign=input.trim().startsWith('-')?-1n:1n;const digits=input.trim().replace(/^[+-]/,'').toLowerCase();if(!digits||digits.length>4096)throw new Error('需要有效整数，最多4096位');for(const digit of digits){const n=parseInt(digit,36);if(!Number.isInteger(n)||n>=base)throw new Error('数字不符合输入进制');value=value*BigInt(base)+BigInt(n);}value*=sign;return pretty({decimal:value.toString(10),binary:value.toString(2),octal:value.toString(8),hex:value.toString(16)});}
function cidr(input:string){const parts=input.trim().split('/');if(parts.length>2)throw new Error('无效 CIDR');const raw=parts[0].split('.');if(raw.length!==4||raw.some(x=>!/^\d{1,3}$/.test(x)||Number(x)>255))throw new Error('无效 IPv4');if(parts[1]!==undefined&&!/^\d{1,2}$/.test(parts[1]))throw new Error('CIDR前缀必须为0–32十进制整数');const prefix=parts[1]===undefined?32:Number(parts[1]);if(!Number.isInteger(prefix)||prefix<0||prefix>32)throw new Error('前缀范围为0–32');const ip=raw.reduce((n,x)=>n*256+Number(x),0);const size=2**(32-prefix);const net=Math.floor(ip/size)*size;const dotted=(n:number)=>[24,16,8,0].map(shift=>(n>>>shift)&255).join('.');return pretty({ip:parts[0],prefix,mask:dotted((0xffffffff<<(32-prefix))*(prefix===0?0:1)),wildcard:dotted(size-1),network:dotted(net),broadcast:dotted(net+size-1),firstUsable:dotted(prefix>=31?net:net+1),lastUsable:dotted(prefix>=31?net+size-1:net+size-2),total:size});}
function text(input:string,o:ToolOptions){
 if(o.action==='clean'){let lines=input.split(/\r?\n/);if(o.trim!=='false')lines=lines.map(x=>x.trim());if(o.empty!=='false')lines=lines.filter(Boolean);if(o.dedupe!=='false')lines=[...new Set(lines)];if(o.sort==='true')lines.sort();return lines.join('\n');}
 if(o.action==='extract')return pretty({emails:[...new Set(input.match(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g)||[])],phones:[...new Set(input.match(/(?<!\d)1[3-9]\d{9}(?!\d)/g)||[])],urls:[...new Set(input.match(/https?:\/\/[^\s<>"']+/g)||[])],ipv4:[...new Set(input.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)||[])].filter(ip=>ip.split('.').every(x=>Number(x)<=255))});
 if(o.action==='case'){const words=input.replace(/([a-z\d])([A-Z])/g,'$1 $2').split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(x=>x.toLowerCase());const cap=(s:string)=>s.charAt(0).toUpperCase()+s.slice(1);return pretty({camel:words.map((w,i)=>i?cap(w):w).join(''),pascal:words.map(cap).join(''),snake:words.join('_'),kebab:words.join('-'),upperSnake:words.join('_').toUpperCase()});}
 return pretty({characters:Array.from(input).length,utf16Units:input.length,bytes:new TextEncoder().encode(input).length,lines:input?input.split(/\r?\n/).length:0,words:input.trim()?input.trim().split(/\s+/u).length:0});
}
function color(input:string){let r:number,g:number,b:number;const hex=input.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);const rgb=input.trim().match(/^rgb\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/i);const hsl=input.trim().match(/^hsl\(\s*([+-]?[\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*\)$/i);
 if(hex){const h=hex[1].length===3?Array.from(hex[1],x=>x+x).join(''):hex[1];[r,g,b]=[0,2,4].map(i=>parseInt(h.slice(i,i+2),16));}
 else if(rgb){[r,g,b]=rgb.slice(1).map(Number);if([r,g,b].some(x=>!Number.isInteger(x)||x>255))throw new Error('RGB通道为0–255整数');}
 else if(hsl){const h=((Number(hsl[1])%360)+360)%360/360,s=Number(hsl[2])/100,l=Number(hsl[3])/100;if(s>1||l>1)throw new Error('HSL百分比为0–100');const hue=(n:number)=>{const k=(n+h*12)%12;return l-s*Math.min(l,1-l)*Math.max(-1,Math.min(k-3,9-k,1));};[r,g,b]=[0,8,4].map(n=>Math.round(hue(n)*255));}
 else throw new Error('请输入 #RGB/#RRGGBB、rgb(r,g,b) 或 hsl(h,s%,l%)');
 const [rr,gg,bb]=[r,g,b].map(v=>v/255),max=Math.max(rr,gg,bb),min=Math.min(rr,gg,bb),delta=max-min;const l=(max+min)/2;let h=0;if(delta){if(max===rr)h=((gg-bb)/delta)%6;else if(max===gg)h=(bb-rr)/delta+2;else h=(rr-gg)/delta+4;h=((h*60)%360+360)%360;}const s=delta?delta/(1-Math.abs(2*l-1)):0;return pretty({hex:'#'+[r,g,b].map(v=>v.toString(16).padStart(2,'0')).join(''),rgb:`rgb(${r}, ${g}, ${b})`,hsl:`hsl(${Number(h.toFixed(2))}, ${Number((s*100).toFixed(2))}%, ${Number((l*100).toFixed(2))}%)`});
}
function pem(input:string){if(!/^\s*-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/.test(input))throw new Error('需要 PEM CERTIFICATE');const data=base64ToBytes(input.replace(/-----[^-]+-----/g,'').replace(/\s/g,''));const word=CryptoJS.lib.WordArray.create(data as never);const fmt=(v:string)=>v.match(/../g)!.join(':').toUpperCase();return pretty({bytes:data.length,sha1:fmt(CryptoJS.SHA1(word).toString()),sha256:fmt(CryptoJS.SHA256(word).toString()),note:'仅计算证书字节指纹，不验证证书签名、有效期或信任链'});}
export async function runTool(id:string,input:string,secondary='',o:ToolOptions={}):Promise<string>{
 checkSize(input);checkSize(secondary);for(const value of Object.values(o))checkSize(value,8192);let result:string;
 switch(id){
 case 'format':{const format=o.format||'json';if(['escape','unescape'].includes(o.action)){if(format!=='json')throw new Error('字符串转义/反转义仅适用于JSON');if(o.action==='escape')result=JSON.stringify(input);else{const parsed=readJson(input);if(typeof parsed!=='string')throw new Error('反转义输入需要是JSON字符串字面量');result=parsed;}break;}if(format==='xml'){result=formatXml(input,o.action==='minify',integer(o.indent,2,2,4));}else if(format==='sql'){if(o.action==='minify')throw new Error('SQL 不提供空白替换压缩，以免改变字符串和注释含义');result=formatSql(input,{language:(o.dialect||'sql') as 'sql',tabWidth:integer(o.indent,2,2,4)});}
 else if(format==='markdown'){if(o.action==='minify')throw new Error('Markdown不提供有损压缩');result=await formatMarkdown(input);}
 else if(format==='toml'&&o.action==='minify')throw new Error('TOML 不提供语义不明的压缩');
 else result=writeData(format,parseData(format,input),o.action==='minify',integer(o.indent,2,2,4));break;}
 case 'convert':result=writeData(o.to||'yaml',parseData(o.from||'json',input));break;
 case 'codec':result=codec(input,o);break;
 case 'time':result=time(input,secondary,o);break;
 case 'cron':{const timezone=o.timezone||'UTC';const anchor=secondary?date(secondary,timezone).toJSDate():new Date();const iter=CronExpressionParser.parse(input,{currentDate:anchor,tz:timezone});result=pretty(Array.from({length:integer(o.count,5,1,100)},()=>DateTime.fromJSDate(iter.next().toDate()).setZone(timezone).toISO()));break;}
 case 'uuid':result=Array.from({length:integer(o.count,1,1,1000)},()=>crypto.randomUUID()).join('\n');break;
 case 'random':result=random(o);break;
 case 'jwt':result=jwt(input,secondary,o);break;
 case 'hash':{const algo=o.algorithm||'sha256';const functions:Record<string,(value:string)=>CryptoJS.lib.WordArray>={md5:CryptoJS.MD5,sha1:CryptoJS.SHA1,sha256:CryptoJS.SHA256,sha512:CryptoJS.SHA512};if(algo==='hmac-sha256'){if(!secondary)throw new Error('请输入HMAC密钥');result=CryptoJS.HmacSHA256(input,secondary).toString();}else{if(!functions[algo])throw new Error('不支持的摘要算法');result=functions[algo](input).toString();}break;}
 case 'text':result=text(input,o);break;
 case 'diff':{checkSize(input,32768);checkSize(secondary,32768);const chunks=o.action==='json'?diffJson(readJson(input) as object,readJson(secondary) as object,{timeout:500,maxEditLength:2000}):diffLines(input,secondary,{timeout:500,maxEditLength:2000});if(!chunks)throw new Error('差异过多或计算超时');result=chunks.map(v=>v.value.split('\n').filter((x,i,a)=>x||i<a.length-1).map(line=>(v.added?'+ ':v.removed?'- ':'  ')+line).join('\n')).join('\n');break;}
 case 'base':result=bases(input,o);break;
 case 'cidr':result=cidr(input);break;
 case 'url':{const url=new URL(input);if(o.action==='query'){const entries=readJson(secondary);if(!Array.isArray(entries)||!entries.every(x=>Array.isArray(x)&&x.length===2&&x.every(v=>typeof v==='string')))throw new Error('查询参数应为 [["key","value"]] 数组');url.search=new URLSearchParams(entries as [string,string][]).toString();result=url.toString();}else result=pretty({protocol:url.protocol,host:url.host,hostname:url.hostname,port:url.port,path:url.pathname,query:Array.from(url.searchParams),hash:url.hash,note:'仅解析，不访问URL'});break;}
 case 'headers':{result=pretty(input.split(/\r?\n/).filter(Boolean).map(line=>{const i=line.indexOf(':');if(i<=0)throw new Error('每行格式为 Header: value');return [line.slice(0,i).trim(),line.slice(i+1).trim()];}));break;}
 case 'cookie':result=pretty(input.split(';').filter(v=>v.trim()).map(part=>{const i=part.indexOf('=');if(i<0)return [part.trim(),''];return [part.slice(0,i).trim(),part.slice(i+1).trim()];}));break;
 case 'ua':result=pretty(new UAParser(input).getResult());break;
 case 'color':result=color(input);break;
 case 'pem':result=pem(input);break;
 case 'csv':result=csv(input,o.action||'toJson');break;
 case 'env':result=convertConfig(input,o.from||'env',o.to||'json');break;
 case 'form':result=convertForm(input,o.from||'json',o.to||'urlencoded');break;
 case 'flatten':result=pretty(o.action==='unflatten'?unflatten(readJson(input)):flatten(readJson(input)));break;
 case 'jsonpath':result=jsonPath(input,secondary||'$');break;
 case 'schema':result=validateSchema(input,secondary);break;
 case 'curl':result=curlCode(input,o.action||'fetch');break;
 default:throw new Error('该工具未接入；AI/OpenAPI 服务适配不在本地转换器中执行');
 }
 if(new TextEncoder().encode(result).length>4*1024*1024)throw new Error('结果超过4MiB，请缩小输入');return result;
}

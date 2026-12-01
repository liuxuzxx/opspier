import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { XMLParser, XMLBuilder, XMLValidator } from 'fast-xml-parser';
import Papa from 'papaparse';
import { Validator, type Schema, type SchemaDraft } from '@cfworker/json-schema';
import { schemaMetas } from './schema-meta.ts';
import { JSONPath } from 'jsonpath-plus';

export const pretty = (value:unknown) => JSON.stringify(value,null,2);
export function checkSize(input:string, max=256*1024) { if(new TextEncoder().encode(input).length>max) throw new Error(`输入不能超过 ${max/1024} KiB`); }
export function checkTree(value:unknown) {
 const queue:[unknown,number][]=[[value,0]];let count=0;
 while(queue.length){const [item,depth]=queue.pop()!;if(++count>50000||depth>80)throw new Error('数据层级或节点过多');
  if(item&&typeof item==='object') for(const v of Object.values(item))queue.push([v,depth+1]);}
 return value;
}
export function readJson(input:string):unknown {return checkTree(JSON.parse(input));}
function xmlCheck(input:string){if(/<!DOCTYPE|<!ENTITY/i.test(input))throw new Error('XML 不支持 DTD 或实体声明');const result=XMLValidator.validate(input);if(result!==true)throw new Error(`XML 校验失败：${result.err.msg}`);}
export function parseData(format:string,input:string):unknown {
 if(format==='json')return readJson(input);
 if(format==='yaml'){const result=parseYaml(input,{maxAliasCount:20,uniqueKeys:true});return checkTree(result);}
 if(format==='toml')return checkTree(parseToml(input));
 if(format==='xml'){xmlCheck(input);return checkTree(new XMLParser({ignoreAttributes:false,attributeNamePrefix:'@_',processEntities:true,parseTagValue:false,parseAttributeValue:false,trimValues:false}).parse(input));}
 throw new Error('不支持的输入格式');
}
export function formatXml(input:string,compact=false,indent=2):string {
 xmlCheck(input);const options={ignoreAttributes:false,attributeNamePrefix:'@_',processEntities:false,parseTagValue:false,parseAttributeValue:false,trimValues:false,preserveOrder:true,commentPropName:'#comment',cdataPropName:'#cdata'};
 const nodes=new XMLParser(options).parse(input);checkTree(nodes);
 let mixed=false;const visit=(items:Record<string,unknown>[])=>{
  const text=items.some(item=>Object.hasOwn(item,'#text')&&String(item['#text']).length>0);
  const elements=items.some(item=>Object.keys(item).some(key=>!['#text',':@'].includes(key)));
  if(text&&elements)mixed=true;
  for(const node of items)for(const [key,value]of Object.entries(node))if(key!==':@'&&Array.isArray(value))visit(value);
 };visit(nodes);
 // Pretty indentation changes mixed-content text nodes; retain compact ordered markup instead.
 return new XMLBuilder({...options,format:!compact&&!mixed,indentBy:' '.repeat(indent)}).build(nodes).trim();
}
export function writeData(format:string,value:unknown,compact=false,indent=2):string {
 if(format==='json')return JSON.stringify(value,null,compact?0:indent);
 if(format==='yaml')return stringifyYaml(value,{lineWidth:0,indent,flowCollectionPadding:false,collectionStyle:compact?'flow':'block'}).trimEnd();
 if(format==='toml'){if(!value||Array.isArray(value)||typeof value!=='object')throw new Error('TOML 顶层必须为对象');return stringifyToml(value as Record<string,unknown>).trimEnd();}
 if(format==='xml'){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).filter(k=>!k.startsWith('?')).length!==1)throw new Error('XML 需要且仅能有一个根元素');const result=new XMLBuilder({ignoreAttributes:false,attributeNamePrefix:'@_',format:!compact,indentBy:' '.repeat(indent),processEntities:true}).build(value);xmlCheck(result);return result.trimEnd();}
 throw new Error('不支持的输出格式');
}
const pointer=(key:string)=>key.replace(/~/g,'~0').replace(/\//g,'~1');
export function flatten(value:unknown):Record<string,unknown> {
 const rows:Record<string,unknown>=Object.create(null);
 const visit=(item:unknown,path:string)=>{if(item&&typeof item==='object'&&Object.keys(item).length){rows[path]=Array.isArray(item)?[]:{};for(const [key,v]of Object.entries(item))visit(v,`${path}/${pointer(key)}`);}else rows[path]=item;};
 visit(value,'');return rows;
}
export function unflatten(value:unknown):unknown {
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('输入应是 JSON Pointer → 值映射');
 const entries=Object.entries(value as Record<string,unknown>).sort(([a],[b])=>a.split('/').length-b.split('/').length);
 if(!Object.hasOwn(value,''))throw new Error('缺少根路径 ""；请使用本工具生成的映射');
 let root:unknown;
 for(const [path,item]of entries){
  if(path!==''&&(!path.startsWith('/')||/~(?:[^01]|$)/.test(path)))throw new Error('无效 JSON Pointer');
  const parts=path===''?[]:path.slice(1).split('/').map(s=>s.replace(/~1/g,'/').replace(/~0/g,'~'));
  const clone=item&&typeof item==='object'?(Array.isArray(item)?[]:Object.create(null)):item;
  if(item&&typeof item==='object'&&Object.keys(item).length)throw new Error('映射中的容器必须为空对象或数组');
  if(!parts.length){root=clone;continue;}
  let current=root as Record<string,unknown>;
  for(const part of parts.slice(0,-1)){if(!current||typeof current!=='object'||!Object.hasOwn(current,part))throw new Error('路径缺少父容器');current=current[part] as Record<string,unknown>;}
  if(!current||typeof current!=='object')throw new Error('路径发生标量冲突');
  const last=parts.at(-1)!;if(Array.isArray(current)&&(!/^(0|[1-9]\d*)$/.test(last)||Number(last)>50000))throw new Error('无效数组下标');
  if(Object.hasOwn(current,last))throw new Error('重复路径');
  Object.defineProperty(current,last,{value:clone,writable:true,enumerable:true,configurable:true});
 }
 return root;
}
export function csv(input:string,action:string):string {
 if(action==='toCsv'){const data=readJson(input);if(!Array.isArray(data))throw new Error('CSV 导出需要对象数组或二维数组');return Papa.unparse(data,{escapeFormulae:true});}
 const parsed=Papa.parse<Record<string,string>>(input,{header:true,skipEmptyLines:'greedy'});
 if(parsed.errors.length)throw new Error(parsed.errors.map(e=>`第${e.row??0}行 ${e.message}`).join('; '));
 if(parsed.meta.renamedHeaders)throw new Error('CSV 表头重复，转换会丢失列名');return pretty(parsed.data);
}
function assertFlat(value:unknown):Record<string,string>{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('配置必须为键值对象');
 const result:Record<string,string>=Object.create(null);for(const [k,v]of Object.entries(value)){if(typeof v==='object'||v===null)throw new Error('配置仅支持扁平标量对象；嵌套结构不能无损转换');result[k]=String(v);}return result;
}
function parseConfig(input:string,format:string):Record<string,string>{
 if(format==='json'||format==='yaml')return assertFlat(parseData(format,input));
 const value:Record<string,string>=Object.create(null);
 for(const [index,line]of input.split(/\r?\n/).entries()){
  if(!line.trim()||/^\s*[#!]/.test(line))continue;
  const match=format==='properties'?line.match(/^[ \t\f]*([^=:\s]+)[ \t\f]*[=:][ \t\f]*(.*)$/):line.match(/^\s*(?:export\s+)?([A-Za-z_][\w]*)\s*=\s*(.*)$/);
  if(!match)throw new Error(`第 ${index+1} 行不是支持的 ${format} 键值配置（不执行插值，不支持续行）`);
  const [,key,raw]=match;if(Object.hasOwn(value,key))throw new Error(`第 ${index+1} 行键重复`);
  if(format==='properties'){
   if(key.includes('\\')||raw.includes('\\'))throw new Error('Properties 反斜线转义不在支持子集中，避免静默损失');
   value[key]=raw;continue;
  }
  let text=raw;if(raw.startsWith('"')){try{text=JSON.parse(raw);}catch{throw new Error(`第${index+1}行双引号转义格式错误`);}}
  else if(raw.startsWith("'")){if(raw.length<2||!raw.endsWith("'")||raw.slice(1,-1).includes("'"))throw new Error('单引号格式不在支持的.env子集中');text=raw.slice(1,-1);}
  else if(raw.includes('#')||raw.endsWith('\\'))throw new Error('.env未引号注释或续行不在支持子集中，请明确引用值');
  value[key]=text;
 }
 return value;
}
export function convertConfig(input:string,from:string,to:string):string {
 const data=parseConfig(input,from);if(to==='json')return pretty(data);if(to==='yaml')return writeData('yaml',data);
 return Object.entries(data).map(([key,value])=>{
  if(to==='env'){if(!/^[A-Za-z_]\w*$/.test(key))throw new Error('环境变量名无效');return `${key}=${JSON.stringify(value)}`;}
  if(!/^[^\s=:\\]+$/.test(key)||/^[#!]/.test(key)||/^[ \t\f]/.test(value)||/[\r\n\\]/.test(value))throw new Error('Properties 键或值需要转义，当前转换拒绝有损输出');
  return `${key}=${value}`;
 }).join('\n');
}
export function convertForm(input:string,from:string,to:string):string {
 let entries:[string,string][];
 if(from==='urlencoded')entries=Array.from(new URLSearchParams(input));
 else {const data=readJson(input);if(Array.isArray(data)){if(!data.every(v=>Array.isArray(v)&&v.length===2&&v.every(x=>typeof x==='string')))throw new Error('表单数组格式为 [["key","value"]]');entries=data as [string,string][];}else entries=Object.entries(assertFlat(data));}
 if(to==='json')return pretty(entries);if(to==='urlencoded')return new URLSearchParams(entries).toString();
 return 'const form = new FormData();\n'+entries.map(([key,val])=>`form.append(${JSON.stringify(key)}, ${JSON.stringify(val)});`).join('\n');
}
export function jsonPath(input:string,expression:string):string {
 checkSize(expression,2048);if(/(?:constructor|prototype|__proto__|globalThis|window|process|require|import|fetch)|[A-Za-z_$][\w$]*\s*\(/.test(expression))throw new Error('JSONPath 只接受字段路径、过滤比较和运算；不允许函数调用或脚本');
 return pretty(JSONPath({path:expression,json:readJson(input) as object,eval:'safe',wrap:true}));
}
export function validateSchema(input:string,schemaText:string):string {
 const schema=readJson(schemaText);if(typeof schema!=='boolean'&&(!schema||typeof schema!=='object'||Array.isArray(schema)))throw new Error('Schema 必须是对象或布尔值');
 let draft:SchemaDraft='7';let metaId='http://json-schema.org/draft-07/schema#';
 if(schema&&typeof schema==='object'&&'$schema'in schema){const id=String(schema.$schema).replace(/#$/,'');
  if(/^https?:\/\/json-schema.org\/draft-07\/schema$/.test(id)){draft='7';}
  else if(id==='https://json-schema.org/draft/2019-09/schema'){draft='2019-09';metaId=id;}
  else if(id==='https://json-schema.org/draft/2020-12/schema'){draft='2020-12';metaId=id;}
  else throw new Error('仅支持 Draft-07 / 2019-09 / 2020-12；不加载其他元Schema');
 }
 const stack=[schema];while(stack.length){const node=stack.pop();if(node&&typeof node==='object'){for(const [key,v]of Object.entries(node)){
  if(key==='$dynamicRef'||key==='$dynamicAnchor')throw new Error('当前标准引擎未支持动态引用关键字；请使用同文档 $ref');
  if((key==='$ref'||key==='$recursiveRef')&&typeof v==='string'&&!v.startsWith('#'))throw new Error('Schema 仅支持同文档引用，不加载外部文件或URL');stack.push(v);
 }}}
 const meta=structuredClone(schemaMetas.find(m=>m.$id===metaId)!);const metaValidator=new Validator(meta as unknown as Schema,draft,false);
 for(const item of schemaMetas){if(item.$id!==metaId)metaValidator.addSchema(structuredClone(item) as unknown as Schema);}
 const shape=metaValidator.validate(schema);if(!shape.valid)throw new Error('Schema本身无效：'+pretty(shape.errors));
 const result=new Validator(schema as Schema|boolean,draft,false).validate(readJson(input));
 return result.valid?'JSON Schema 校验通过':pretty(result.errors);
}

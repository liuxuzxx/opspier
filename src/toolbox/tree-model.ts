export type JsonTreeNode={path:string;label:string;kind:string;copyValue:string;copyProperty?:string;children:JsonTreeNode[]};
export function buildJsonTree(input:string):JsonTreeNode{
 if(new TextEncoder().encode(input).length>64*1024)throw new Error('JSON树输入大小超过64KiB，请使用文本模式');
 let count=0;const visit=(value:unknown,path:string,key:string,parentObject:boolean,depth:number):JsonTreeNode=>{
  if(++count>2000)throw new Error('JSON树超过2000个节点，请使用文本模式');if(depth>40)throw new Error('JSON树深度超过40层，请使用文本模式');
  const kind=value===null?'null':Array.isArray(value)?'array':typeof value;const text=JSON.stringify(value,null,2);const label=path?key:'$';
  const children=value&&typeof value==='object'?Object.entries(value).map(([name,child])=>visit(child,path+'/'+name.replace(/~/g,'~0').replace(/\//g,'~1'),name,!Array.isArray(value),depth+1)):[];
  return {path,label,kind,copyValue:text,copyProperty:parentObject?JSON.stringify(key)+': '+text:undefined,children};
 };return visit(JSON.parse(input),'','$',false,0);
}

export type CurlRequest={method:string;url:string;headers:[string,string][];body:string;hasBody:boolean};
function tokens(input:string):string[]{
 if(/[\r\n]/.test(input.replace(/\\\r?\n/g,'')))throw new Error('仅支持一个 cURL 命令');
 input=input.replace(/\\\r?\n/g,' ');const out:string[]=[];let current='';let quote='';let started=false;
 for(let i=0;i<input.length;i++){const c=input[i];
  if(quote){if(c===quote){quote='';continue;}if(c==='\\'&&quote==='"'&&['"','\\'].includes(input[i+1]??'')){current+=input[++i];continue;}if(quote==='"'&&(c==='$'||c==='`'))throw new Error('不支持 shell 展开');current+=c;continue;}
  if(c==='"'||c==="'"){quote=c;started=true;continue;}
  if(c==='\\'){if(i+1>=input.length)throw new Error('转义未完成');current+=input[++i];started=true;continue;}
  if(/[;&|<>`$()]/.test(c))throw new Error('拒绝 shell 表达式或多个命令');
  if(/\s/.test(c)){if(started){out.push(current);current='';started=false;}continue;}
  current+=c;started=true;
 }
 if(quote)throw new Error('引号未闭合');if(started)out.push(current);return out;
}
export function parseCurl(input:string):CurlRequest{
 const args=tokens(input);if(args.shift()!=='curl')throw new Error('命令必须以 curl 开始');
 const result:CurlRequest={method:'GET',url:'',headers:[],body:'',hasBody:false};let explicit=false;let body=false;
 for(let i=0;i<args.length;i++){
  const arg=args[i];if(['--compressed','--silent','-s','--show-error','-S'].includes(arg))continue;
  let opt=arg;let val:string|undefined;
  if(arg.startsWith('--')&&arg.includes('=')){const at=arg.indexOf('=');opt=arg.slice(0,at);val=arg.slice(at+1);}
  if(['-X','--request','-H','--header','--url','-d','--data','--data-raw','--data-binary'].includes(opt)){
   val??=args[++i];if(val===undefined)throw new Error('cURL 选项缺少值');
   if(opt==='-X'||opt==='--request'){result.method=val.toUpperCase();explicit=true;}
   else if(opt==='-H'||opt==='--header'){const at=val.indexOf(':');if(at<=0||/[\r\n]/.test(val))throw new Error('Header 格式错误');result.headers.push([val.slice(0,at).trim(),val.slice(at+1).trim()]);}
   else if(opt==='--url'){if(result.url)throw new Error('仅支持一个URL');result.url=val;}
   else {if(body)throw new Error('多个 body 选项需手动合并后导入');if(val.startsWith('@')&&opt!=='--data-raw')throw new Error('不读取 @文件');result.body=val;result.hasBody=true;body=true;}
  }else if(arg.startsWith('-'))throw new Error(`不支持的选项 ${arg}`);
  else {if(result.url)throw new Error('仅支持一个URL');result.url=arg;}
 }
 const url=new URL(result.url);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error('需要 HTTP(S) URL 且不能内嵌账号');
 if(!/^[A-Z]+$/.test(result.method))throw new Error('HTTP方法无效');if(body&&!explicit)result.method='POST';if(body&&!result.headers.some(([key])=>key.toLowerCase()==='content-type'))result.headers.push(['Content-Type','application/x-www-form-urlencoded']);return result;
}
export function curlCode(input:string,action:string):string {
 const request=parseCurl(input);if(action==='parse')return JSON.stringify(request,null,2);
 const headers=JSON.stringify(request.headers);const init=`{\n  method: ${JSON.stringify(request.method)},\n  headers: ${headers}${request.hasBody?',\n  body: '+JSON.stringify(request.body):''}\n}`;
 if(action==='axios'){
  const headerObject:Record<string,string>=Object.create(null);const names=new Set<string>();
  for(const [name,value]of request.headers){const key=name.toLowerCase();if(names.has(key))throw new Error('Axios代码不支持重复Header，请先明确合并语义');names.add(key);headerObject[name]=value;}
  return `axios.request(${JSON.stringify({url:request.url,method:request.method,headers:headerObject,data:request.hasBody?request.body:undefined},null,2)});`;
 }
 if(request.hasBody&&['GET','HEAD'].includes(request.method))throw new Error('Fetch不允许GET/HEAD带Body，请改用其他方法或输出结构化数据');
 return `fetch(${JSON.stringify(request.url)}, ${init});`;
}

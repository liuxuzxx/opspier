import test from 'node:test';
import assert from 'node:assert/strict';
import { runTool } from '../src/toolbox/engine.ts';
const run = (id:string, input='', secondary='', options:Record<string,string>={}) => runTool(id,input,secondary,options);

test('formatters validate malformed data and preserve JSON scalars during conversion',async()=>{
 assert.equal(await run('format','{"a":[1,true]}','',{format:'json',action:'minify'}),'{"a":[1,true]}');
 await assert.rejects(run('format','{bad','',{format:'json'}));
 assert.equal((await run('convert','enabled: true\ncount: 2','',{from:'yaml',to:'json'})).trim(),'{\n  "enabled": true,\n  "count": 2\n}');
 await assert.rejects(run('format','<!DOCTYPE x [<!ENTITY a SYSTEM "file:///etc/passwd">]><x>&a;</x>','',{format:'xml'}));
});
test('UTF8 and entity codecs round trip non-BMP characters and reject malformed Base64',async()=>{
 assert.equal(await run('codec','中文😀','',{format:'base64',action:'encode'}),'5Lit5paH8J+YgA==');
 assert.equal(await run('codec','5Lit5paH8J+YgA==','',{format:'base64',action:'decode'}),'中文😀');
 assert.equal(await run('codec','\\uD83D\\uDE00','',{format:'unicode',action:'decode'}),'😀');
 assert.equal(await run('codec','&copy; &#x1f600;','',{format:'html',action:'decode'}),'© 😀');
 await assert.rejects(run('codec','%%%','',{format:'base64',action:'decode'}));
});
test('standard JSONPath supports filters without evaluating scripts',async()=>{
 assert.equal(await run('jsonpath','{"items":[{"n":1},{"n":3}]}','$.items[*].n'),'[\n  1,\n  3\n]');
 assert.equal(await run('jsonpath','{"items":[{"n":1},{"n":3}]}','$.items[?(@.n > 1)].n'),'[\n  3\n]');
 await assert.rejects(run('jsonpath','{}',"$[?(globalThis.fetch('https://example.invalid'))]"));
});
test('JSON Schema validates nested data and rejects remote references',async()=>{
 const schema=JSON.stringify({type:'object',required:['items'],properties:{items:{type:'array',items:{type:'integer',minimum:2}}},additionalProperties:false});
 assert.match(await run('schema','{"items":[3]}',schema),/通过/);
 assert.match(await run('schema','{"items":[1.5]}',schema),/integer|>= 2/);
 await assert.rejects(run('schema','{}','{"$ref":"https://example.invalid/schema"}'));
});
test('flatten round trips escaped keys and arrays without prototype pollution',async()=>{
 const input='{"a/b":{"~x":[1,null]},"__proto__":{"safe":true}}';
 const flat=await run('flatten',input,'',{action:'flatten'});
 const value=JSON.parse(await run('flatten',flat,'',{action:'unflatten'}));
 assert.deepEqual(value,JSON.parse(input));
 assert.equal(({} as {safe?:boolean}).safe,undefined);
 await assert.rejects(run('flatten','{"/a":1,"/a/b":2} winning','',{action:'unflatten'}));
});
test('CSV keeps quoted newlines and blocks spreadsheet formula execution on export',async()=>{
 assert.deepEqual(JSON.parse(await run('csv','name,note\n"A,B","line1\nline2"','',{action:'toJson'})),[{name:'A,B',note:'line1\nline2'}]);
 assert.match(await run('csv','[{"name":"=1+1"}]','',{action:'toCsv'}),/'=1\+1/);
});
test('network and URL helpers handle boundaries and retain duplicate query parameters',async()=>{
 const cidr=JSON.parse(await run('cidr','192.168.1.3/31'));
 assert.equal(cidr.network,'192.168.1.2');assert.equal(cidr.lastUsable,'192.168.1.3');
 await assert.rejects(run('cidr','1.2.3.999/24'));
 assert.equal(await run('base','9007199254740993','',{base:'10'}),JSON.stringify({decimal:'9007199254740993',binary:'100000000000000000000000000000000000000000000000000001',octal:'400000000000000001',hex:'20000000000001'},null,2));
 const url=JSON.parse(await run('url','https://example.test/a?x=1&x=2#hi'));
 assert.deepEqual(url.query,[['x','1'],['x','2']]);
 assert.deepEqual(JSON.parse(await run('headers','X-Test: a:b\nX-Test: c')), [['X-Test','a:b'],['X-Test','c']]);
});
test('JWT HS256 generation verifies signatures but never calls remote key endpoints',async()=>{
 const token=await run('jwt','{"sub":"test","exp":1}','test-secret',{action:'sign'});
 assert.equal(JSON.parse(await run('jwt',token,'test-secret',{action:'verify'})).signatureValid,true);
 assert.equal(JSON.parse(await run('jwt',token,'wrong',{action:'verify'})).signatureValid,false);
 await assert.rejects(run('jwt','{}','test-secret',{action:'sign',header:'{"alg":"none"}'}));
 assert.equal(await run('hash','abc','',{algorithm:'sha256'}),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
test('time zone conversion and Cron use explicit IANA timezones and fail invalid dates',async()=>{
 const result=JSON.parse(await run('time','2026-01-01T00:00:00Z','',{action:'inspect',timezone:'Asia/Shanghai'}));
 assert.equal(result.zoned,'2026-01-01T08:00:00.000+08:00');
 await assert.rejects(run('time','2026-02-30','',{action:'inspect'}));
 const times=JSON.parse(await run('cron','0 9 * * *','2026-01-01T00:00:00Z',{timezone:'Asia/Shanghai',count:'2'}));
 assert.equal(times[0],'2026-01-01T09:00:00.000+08:00');
});
test('random generation validates alphabets and output bounds',async()=>{
 const value=await run('random','','',{kind:'string',alphabet:'ab',length:'64',count:'2'});
 assert.match(value,/^[ab]{64}\n[ab]{64}$/);
 await assert.rejects(run('random','','',{alphabet:'a',length:'0'}));
 const ids=(await run('uuid','','',{count:'2'})).split('\n');
 assert.equal(new Set(ids).size,2);for(const id of ids) assert.match(id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
test('configuration and form converters reject lossy nested configuration and preserve repeated form fields',async()=>{
 assert.equal(await run('env','A=one\nB="two words"','',{from:'env',to:'json'}),'{\n  "A": "one",\n  "B": "two words"\n}');
 await assert.rejects(run('env','{"a":{"b":1}}','',{from:'json',to:'env'}));
 assert.equal(await run('form','x=1&x=2','',{from:'urlencoded',to:'json'}),'[\n  [\n    "x",\n    "1"\n  ],\n  [\n    "x",\n    "2"\n  ]\n]');
});
test('cURL conversion treats input as data and rejects shell execution and unsupported flags',async()=>{
 const parsed=JSON.parse(await run('curl',"curl -X POST 'https://example.test/a' -H 'Content-Type: text/plain' --data-raw 'hello'",'',{action:'parse'}));
 assert.equal(parsed.method,'POST');assert.equal(parsed.body,'hello');
 await assert.rejects(run('curl',"curl https://example.test/$(whoami)"));
 await assert.rejects(run('curl',"curl https://example.test -o /tmp/result"));
});
test('input limits and unsupported services fail explicitly rather than returning fabricated results',async()=>{
 await assert.rejects(run('format','x'.repeat(256*1024+1),'',{format:'json'}));
});
test('JSON indent selection changes output and invalid schemas never claim successful validation',async()=>{
 assert.equal(await run('format','{"a":1}','',{format:'json',indent:'4'}),'{\n    "a": 1\n}');
 await assert.rejects(run('schema','{}','123'));
 await assert.rejects(run('schema','{}','{"$schema":"https://example.invalid/unknown"}'));
});
test('Schema and JSONPath remain usable when dynamic code generation is forbidden by CSP',async()=>{
 const original=globalThis.Function;
 try{
  globalThis.Function=function(){throw new Error('CSP blocked dynamic code');} as unknown as FunctionConstructor;
  assert.match(await run('schema','"ok"','{"type":"string","pattern":"^ok$"}'),/通过/);
  assert.equal(await run('jsonpath','{"items":[{"n":2}]}','$.items[?(@.n > 1)].n'),'[\n  2\n]');
 }finally{globalThis.Function=original;}
});
test('XML formatting retains leading zeros, text whitespace, comments and mixed-content order',async()=>{
 const input='<root><code>00123</code><text> true </text></root>';
 const output=await run('format',input,'',{format:'xml'});
 assert.match(output,/<code>00123<\/code>/);assert.match(output,/<text> true <\/text>/);
 const mixed='<p>Hello <b>world</b>!</p>';
 assert.equal(await run('format',mixed,'',{format:'xml'}),mixed);
 assert.equal(await run('format','<root><!--note--><![CDATA[ <x> ]]></root>','',{format:'xml',action:'minify'}),'<root><!--note--><![CDATA[ <x> ]]></root>');
 assert.equal(JSON.parse(await run('convert',input,'',{from:'xml',to:'json'})).root.code,'00123');
});
test('cURL code preserves empty bodies and form Content-Type and produces valid Axios headers',async()=>{
 const parsed=JSON.parse(await run('curl',"curl https://example.test -d ''",'',{action:'parse'}));assert.equal(parsed.method,'POST');assert.deepEqual(parsed.headers,[['Content-Type','application/x-www-form-urlencoded']]);
 assert.match(await run('curl',"curl https://example.test -d ''",'',{action:'fetch'}),/body: ""/);
 assert.match(await run('curl',"curl https://example.test -H 'X-Test: value' -d 'a=1'",'',{action:'axios'}),/"headers": \{\s*"X-Test": "value"/);
 await assert.rejects(run('curl',"curl https://example.test -H 'X-Test: a' -H 'x-test: b'",'',{action:'axios'}),/重复/);
});
test('CIDR rejects an empty or nondecimal prefix and JSON string escapes round trip',async()=>{
 for(const input of ['1.2.3.4/','1.2.3.4/2e1','1.2.3.4/+1'])await assert.rejects(run('cidr',input));
 const escaped=await run('format','line 1\n"line 2"','',{format:'json',action:'escape'});
 assert.equal(escaped,'"line 1\\n\\"line 2\\""');
 assert.equal(await run('format',escaped,'',{format:'json',action:'unescape'}),'line 1\n"line 2"');
});
test('Markdown formatter preserves code-block text and hard line breaks',async()=>{
 const input='# Heading\n\n```text\nline  \n\n\nnext\n```\n\nline  \nbreak\n';
 const output=await run('format',input,'',{format:'markdown'});
 assert.match(output,/line  \n\n\nnext/);assert.match(output,/line  \nbreak/);
});
test('structured XML conversion decodes entities and re-escapes literal text without creating markup',async()=>{
 const xml='<root><text>&lt;word&gt; &amp; "quoted"</text></root>';
 const data=await run('convert',xml,'',{from:'xml',to:'json'});
 assert.equal(JSON.parse(data).root.text,'<word> & "quoted"');
 assert.equal(await run('convert',data,'',{from:'json',to:'xml'}),'<root>\n  <text>&lt;word&gt; &amp; &quot;quoted&quot;</text>\n</root>');
});
test('Properties conversion preserves quote characters rather than applying dotenv string parsing',async()=>{
 const properties='DOUBLE="quoted"\nSINGLE=\'literal\'';
 const data=await run('env',properties,'',{from:'properties',to:'json'});
 assert.deepEqual(JSON.parse(data),{DOUBLE:'"quoted"',SINGLE:"'literal'"});
 assert.equal(await run('env',data,'',{from:'json',to:'properties'}),properties);
 await assert.rejects(run('env','VALUE="line\\ntext"','',{from:'properties',to:'json'}),/转义/);
});
test('Properties export rejects values and keys that would be read back with different meaning',async()=>{
 for(const value of [' leading','\tleading','\fleading'])await assert.rejects(run('env',JSON.stringify({VALUE:value}),'',{from:'json',to:'properties'}),/转义|有损/);
 await assert.rejects(run('env','VALUE=" leading"','',{from:'env',to:'properties'}),/转义|有损/);
 await assert.rejects(run('env','{"#comment":"value"}','',{from:'json',to:'properties'}));
});
test('dotenv strict subset rejects unquoted inline comments and unsupported multiline forms',async()=>{
 for(const input of ['VALUE=word # comment','VALUE=word#comment','VALUE="line\nnext"','VALUE=word\\'])await assert.rejects(run('env',input,'',{from:'env',to:'json'}));
 assert.deepEqual(JSON.parse(await run('env','VALUE="word#literal"','',{from:'env',to:'json'})),{VALUE:'word#literal'});
});

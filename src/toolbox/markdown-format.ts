import { format } from 'prettier/standalone';
import * as markdown from 'prettier/plugins/markdown';
type Node={type:string;position?:{start:{offset:number;column:number};end:{offset:number}};children?:Node[]};
function codeNodes(root:Node):Node[]{const nodes:Node[]=[];const visit=(node:Node)=>{if(node.type==='code')nodes.push(node);else node.children?.forEach(visit);};visit(root);return nodes;}
export async function formatMarkdown(input:string):Promise<string>{
 const original=codeNodes(await markdown.parsers.markdown.parse(input,{} as never) as Node);
 // Reindenting nested code changes literal content; keep such documents unchanged.
 if(original.some(node=>node.position?.start.column!==1))return input;
 let result=await format(input,{parser:'markdown',plugins:[markdown],proseWrap:'preserve',embeddedLanguageFormatting:'off'});
 const formatted=codeNodes(await markdown.parsers.markdown.parse(result,{} as never) as Node);
 if(formatted.length!==original.length)throw new Error('Markdown代码块无法保真格式化，请保留原文');
 for(let i=original.length-1;i>=0;i--){const source=original[i].position!;const target=formatted[i].position!;result=result.slice(0,target.start.offset)+input.slice(source.start.offset,source.end.offset)+result.slice(target.end.offset);}
 return result;
}

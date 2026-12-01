import { useMemo,useState } from 'react';
import { Alert,Button,Space,Typography } from 'antd';
import { buildJsonTree,type JsonTreeNode } from './tree-model.ts';
function Item({node,expanded,onCopy}:{node:JsonTreeNode;expanded:boolean;onCopy:(text:string)=>void}){
 const buttons=<span className="toolbox-tree-copy"><Button size="small" type="text" aria-label={'复制值 '+(node.path||'$')} onClick={event=>{event.preventDefault();event.stopPropagation();onCopy(node.copyValue);}}>复制值</Button>{node.copyProperty!==undefined&&<Button size="small" type="text" aria-label={'复制字段 '+node.path} onClick={event=>{event.preventDefault();event.stopPropagation();onCopy(node.copyProperty!);}}>复制字段</Button>}</span>;
 if(node.kind==='object'||node.kind==='array')return <details className="toolbox-tree-node" open={expanded||node.path===''}><summary><span className="toolbox-tree-key">{node.label}</span><span className="toolbox-tree-type">{node.kind==='array'?'[ '+node.children.length+' ]':'{ '+node.children.length+' }'}</span>{buttons}</summary><div className="toolbox-tree-children">{node.children.map(child=><Item key={child.path} node={child} expanded={expanded} onCopy={onCopy}/>)}</div></details>;
 return <div className="toolbox-tree-leaf"><span className="toolbox-tree-key">{node.label}</span><span className="toolbox-tree-value" title={node.copyValue.length<=500?node.copyValue:undefined}>{node.copyValue.length>160?node.copyValue.slice(0,160)+'…':node.copyValue}</span>{buttons}</div>;
}
export function JsonTree({text,onCopy}:{text:string;onCopy:(text:string)=>void}){
 const [expanded,setExpanded]=useState(false);const [epoch,setEpoch]=useState(0);const parsed=useMemo(()=>{try{return {node:buildJsonTree(text),error:''};}catch(error){return {node:null,error:String((error as Error).message)};}},[text]);
 if(parsed.error)return <Alert type="info" title={parsed.error} description="树视图最多64KiB、2000节点、40层。完整结果仍可在文本模式查看和复制。"/>;
 return <div className="toolbox-json-tree"><Space style={{marginBottom:12}}><Button size="small" onClick={()=>{setExpanded(true);setEpoch(value=>value+1);}}>全部展开</Button><Button size="small" onClick={()=>{setExpanded(false);setEpoch(value=>value+1);}}>折叠分支</Button><Typography.Text type="secondary" style={{fontSize:12}}>点击节点展开，字段和值均可单独复制</Typography.Text></Space>{parsed.node&&<Item key={text+epoch} node={parsed.node} expanded={expanded} onCopy={onCopy}/>}</div>;
}

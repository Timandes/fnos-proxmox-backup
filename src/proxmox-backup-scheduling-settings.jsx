import React,{useState} from 'react';
export function SchedulingSettings({settings,disabled=false,onSave,onDirty=()=>{}}){
 const [limit,setLimit]=useState(settings?.scheduledConcurrency??2);
 return <section className="card detail"><h3>定时执行并发</h3><form aria-label="定时并发设置" onSubmit={e=>{e.preventDefault();onSave({scheduledConcurrency:limit});}}><fieldset disabled={disabled}><label>最大同时执行数量<select name="scheduledConcurrency" value={limit} onChange={e=>{setLimit(Number(e.target.value));onDirty();}}>{Array.from({length:8},(_,i)=><option key={i} value={i+1}>{i+1}</option>)}</select></label><p className="note">默认 2，可设置 1–8。定时请求按接收顺序等待，等待计入超时。调低上限不停止已运行执行；手动执行不占此额度。</p><button className="primary">保存设置</button></fieldset></form></section>;
}

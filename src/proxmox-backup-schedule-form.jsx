import React,{useState,useRef} from 'react';
import {workflowRequest,workflowMessage} from './proxmox-backup-workflow-api.mjs';
import {Time} from './proxmox-backup-ui.jsx';
export function ScheduleForm({task,disabled=false,onSave,onCancel,onDirty=()=>{},secure=true}){
 const expectedRevision=useRef(task.expectedRevision);
 const [draft,setDraft]=useState(()=>structuredClone(task.schedule??{enabled:false,mode:'simple',timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC',simple:{frequency:'daily',time:'02:00'}}));
 const [preview,setPreview]=useState(null),[error,setError]=useState(''),[previewing,setPreviewing]=useState(false);
 function change(patch){setDraft(d=>({...d,...patch}));setPreview(null);setError('');onDirty();}
 const simple=draft.simple??{frequency:'daily',time:'02:00'};
 function rule(patch){change({simple:{...simple,...patch}});}
 function schedule(){return draft.mode==='cron'?{enabled:draft.enabled,mode:'cron',timeZone:draft.timeZone,expression:draft.expression??''}:{enabled:draft.enabled,mode:'simple',timeZone:draft.timeZone,simple:{frequency:simple.frequency,time:simple.time,...(simple.frequency==='weekly'?{weekDays:simple.weekDays??[1]}:simple.frequency==='monthly'?{monthDay:simple.monthDay??'last'}:{})}};}
 async function showPreview(){setPreviewing(true);setError('');try{const result=await workflowRequest('scheduling/preview',{method:'POST',secure,body:{schedule:schedule()}});setPreview(result.occurrences);}catch(e){setError(e.code);}finally{setPreviewing(false);}}
 return <form aria-label="定时设置" onSubmit={e=>{e.preventDefault();onSave(schedule(),expectedRevision.current);}}><fieldset disabled={disabled}>
 <label className="check"><input name="enabled" type="checkbox" checked={draft.enabled} onChange={e=>change({enabled:e.target.checked})}/>启用定时执行</label>
 <div className="schedule-modes">{[['simple','简单配置'],['cron','高级 Cron']].map(([mode,label])=><button key={mode} type="button" aria-pressed={draft.mode===mode} onClick={()=>change({mode})}>{label}</button>)}</div>
 {draft.mode==='simple'?<><div className="field-row"><label>执行周期<select name="frequency" value={simple.frequency} onChange={e=>change({simple:{frequency:e.target.value,time:simple.time,...(e.target.value==='weekly'?{weekDays:[1]}:e.target.value==='monthly'?{monthDay:'last'}:{})}})}><option value="daily">每日</option><option value="weekly">每周</option><option value="monthly">每月</option></select></label><label>执行时间<input name="time" type="time" required value={simple.time} onChange={e=>rule({time:e.target.value})}/></label></div>
 {simple.frequency==='weekly'&&<div className="weekdays">{[1,2,3,4,5,6,7].map(day=><label className="check" key={day}><input name="weekDay" type="checkbox" checked={(simple.weekDays??[1]).includes(day)} onChange={e=>rule({weekDays:e.target.checked?[...(simple.weekDays??[1]),day]:(simple.weekDays??[1]).filter(n=>n!==day)})}/>周{'一二三四五六日'[day-1]}</label>)}</div>}
 {simple.frequency==='monthly'&&<label>每月日期<select name="monthDay" value={simple.monthDay??'last'} onChange={e=>rule({monthDay:e.target.value==='last'?'last':Number(e.target.value)})}>{Array.from({length:31},(_,i)=><option key={i} value={i+1}>{i+1}日</option>)}<option value="last">月底</option></select><span className="hint">该月没有所选日期时跳过；月底按当月最后一天执行。</span></label>}</>:<label>Cron 表达式<input name="expression" required value={draft.expression??''} onChange={e=>change({expression:e.target.value})}/><span className="hint">原样提交后端校验，支持五段和六段表达式。</span></label>}
 <label>执行时区<input name="timeZone" required value={draft.timeZone} onChange={e=>change({timeZone:e.target.value})}/><span className="hint">新配置默认浏览器当前时区，可指定 IANA 时区。</span></label>
 <div className="note">夏令时不存在的时刻跳过，重复时刻执行一次。关闭计划取消未开始的定时执行，已开始的执行继续。重启不补跑、不重试。</div>
 {error&&<p role="alert">{workflowMessage(error)}</p>}{preview&&<div aria-label="未来执行时间">{preview.length?preview.map(value=><p key={value}><Time value={value}/></p>):'没有未来执行时间'}</div>}
 <div className="panel-footer"><button type="button" onClick={onCancel}>取消</button><button type="button" disabled={previewing} onClick={showPreview}>预览未来执行时间</button><button className="primary">保存定时设置</button></div></fieldset></form>;
}

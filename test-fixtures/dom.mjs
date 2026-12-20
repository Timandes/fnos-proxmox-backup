import {Window} from 'happy-dom';
import React,{act} from 'react';

export async function mount(Component,props={}){
 const window=new Window({url:'http://localhost/',settings:{disableJavaScriptEvaluation:true,disableJavaScriptFileLoading:true,disableCSSFileLoading:true,disableIframePageLoading:true}});
 const keys=['window','document','navigator','HTMLElement','Event','MouseEvent','KeyboardEvent','FormData','matchMedia','IS_REACT_ACT_ENVIRONMENT'];
 const previous=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:key==='matchMedia'?window.matchMedia.bind(window):window[key]});
 const {createRoot}=await import('react-dom/client');
 const container=document.createElement('div');document.body.append(container);const root=createRoot(container);
 const flush=async fn=>{await act(async()=>{await fn?.();await new Promise(resolve=>setTimeout(resolve,0));});};
 async function close(){try{await flush(()=>root.unmount());await window.happyDOM.cancelAsync();window.close();}finally{for(const [key,descriptor] of previous)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}}
 try{await flush(()=>root.render(React.createElement(Component,props)));}catch(error){await close();throw error;}
 return {container,window,flush,async click(element){assertElement(element);await flush(()=>element.click());},async change(element,value){assertElement(element);await flush(()=>{const setter=Object.getOwnPropertyDescriptor(element.tagName==='SELECT'?window.HTMLSelectElement.prototype:window.HTMLInputElement.prototype,'value').set;setter.call(element,String(value));element.dispatchEvent(new window.Event(element.tagName==='SELECT'?'change':'input',{bubbles:true}));});},async submit(form){await flush(()=>form.dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})));},close};
}
function assertElement(element){if(!element)throw new Error('Expected DOM element');}

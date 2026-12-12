import {createCloudPanel} from './cloud-panel.js';
const secret=location.hash.slice(1);
history.replaceState(null,'','/');
const status=document.querySelector('#sideStatus');
const stopped=()=>{document.getElementById('cloudView').hidden=true;status.textContent='连接已断开。请在 Gauge 的「云端」页重新生成侧栏链接。';};
const bridge=async ({name})=>{
  if(name==='list_cloud_threads')return {_meta:{cloudThreads:{status:'available',threads:[{id:'task',title:'所选云端任务'}]}}};
  const counts=name==='get_cloud_recording';
  if(!counts&&name!=='get_cloud_turn_costs')throw Error();
  try{
    const res=await fetch(counts?'/counts':'/turns',{method:'POST',headers:{Authorization:'Bearer '+secret},credentials:'omit',redirect:'error'});
    if(!res.ok)throw Error();
    const value=await res.json();
    if(counts){
      document.getElementById('cloudView').hidden=false;
      status.textContent='只读 · '+new Date().toLocaleTimeString('zh-CN')+' 更新';
    }
    return {_meta:{[counts?'cloudRecording':'cloudTurns']:value}};
  }catch{if(counts)stopped();throw Error();}
};
if(!/^[a-f0-9]{64}$/.test(secret))stopped();
else {
  const panel=createCloudPanel(bridge,()=> 'task');
  panel.activate();
  setInterval(()=>{if(!document.hidden)panel.tick();},4000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)panel.refresh();});
  document.getElementById('sideRefresh').onclick=()=>panel.refresh();
}

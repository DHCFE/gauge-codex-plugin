import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {isCloudId} from './cloud-usage.mjs';

// A local, read-only view for hosts which cannot load a local MCP App in a
// remote thread. One fixed task, no arbitrary RPC, no credential in the path.
export function createCloudSide({identity, snapshot, history, html, now=Date.now}) {
  const views = new Map();
  const close = id => {
    const view=views.get(id);
    if(!view)return;
    clearInterval(view.timer);
    views.delete(id);
    view.server.close();
    view.server.closeAllConnections();
  };
  async function open(id) {
    const account=identity();
    if(!account||!isCloudId(id))throw Error('unavailable');
    close(id);
    if(views.size>=4)close(views.keys().next().value);
    const secret=randomBytes(32).toString('hex');
    let origin, last=now(), saved, turns, savedAt=-Infinity, turnsAt=-Infinity;
    const valid=()=>identity()===account && now()-last < 30*60_000 && views.get(id)===view;
    const server=createServer(async (req,res)=>{
      res.setHeader('Cache-Control','no-store');
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
      const fail=(code=403)=>{res.writeHead(code);res.end();};
      if(!origin||!valid()||'http://'+req.headers.host!==origin)return fail();
      if(req.method==='GET'&&req.url==='/'){
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html);return;
      }
      if(req.method!=='POST'||req.headers.origin!==origin||
          req.headers.authorization!=='Bearer '+secret||!['/counts','/turns'].includes(req.url))return fail();
      last=now();
      try {
        let value;
        if(req.url==='/counts'){
          if(now()-savedAt>1800||!saved){
            savedAt=now();
            saved=Promise.resolve(snapshot(id)).then(v=>{
              if(!v.data||v.data.threadId!==id||v.storageIssue)throw Error();
              const row=v.data.threads[id];
              return {status:v.status,enabled:v.enabled,watching:v.watching?.includes(id)?['task']:[],
                data:{threadId:'task',threads:row?{task:row}:{},turns:v.data.turns,verifiedAt:v.data.verifiedAt}};
            });
          }
          value=await saved;
        }else{
          if(now()-turnsAt>30000||!turns){
            turnsAt=now();
            turns=Promise.resolve(history(id)).then(v=>{
              if(v.threadId!==id||v.status!=='available')throw Error();
              return {status:'available',title:v.title,threadId:'task',turns:v.turns,billingStatus:v.billingStatus};
            });
          }
          value=await turns;
        }
        if(!valid())return fail();
        res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(value));
      }catch{fail(503);}
    });
    const view={server};
    views.set(id,view);
    try{
      await new Promise((ok,bad)=>server.once('error',bad).listen(0,'127.0.0.1',ok));
      if(!valid())throw Error();
      origin='http://127.0.0.1:'+server.address().port;
      view.timer=setInterval(()=>{if(!valid())close(id);},15000);
      view.timer.unref();
      server.unref();
      return origin+'/#'+secret;
    }catch{if(views.get(id)===view)close(id);throw Error('unavailable');}
  }
  return {open,close:()=>{for(const id of views.keys())close(id);}};
}

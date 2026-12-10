const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const originalLoad = Module._load;
const native = { window: {}, workspace: { getConfiguration: () => ({ get: (_, d) => d }) } };
Module._load = function(name, ...args) { return name === 'vscode' ? native : originalLoad.call(this, name, ...args); };
const { PullRequests } = require('../out/pullRequests');
Module._load = originalLoad;

function fixture(t, { failFirst = false, choices = ['main'], pending = false, claimFailure = false, otherError } = {}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pr-retry-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for(const rel of ['api','web']) {fs.mkdirSync(path.join(root,rel));execFileSync('git',['init','-q'],{cwd:path.join(root,rel)});}
  const pr={path:'api',branch:'feature/task',base:'invalid-local-base',headSha:'a'.repeat(40),title:'Título preservado',body:'Descrição preservada',error:'Falha antiga'};
  const web={...pr,path:'web',base:'main',error:otherError,...(!otherError ? {url:'https://github.com/team/web/pull/1',publishedHeadSha:pr.headSha} : {})};
  const task={id:'task',project:'demo',repoRoot:root,status:'done',remote:true,runner:'machine',pullRequests:[pr,web],
    repoStates:['api','web'].map(rel=>({rel,root:path.join(root,rel),dir:path.join(root,rel),touched:true})),
    prRequest:{id:'old-job',status:pending?'processing':'failed',updatedAt:new Date().toISOString()}};
  const calls={requests:[],publications:[],choices:[],notifications:[],cancelled:0,followUps:0};
  const queue={isLocal:()=>true,connection:()=>({url:'https://example.invalid'}),worktreeRoot:path.join(root,'storage'),get:()=>task,
    updateLocalState:(_,patch)=>Object.assign(task,structuredClone(patch)),refresh:async()=>{},followUp:async()=>{calls.followUps++;}};
  const ctx={globalState:{get:()=>({'https://example.invalid:demo:github.com':'work'})}};
  let index=0, publications=0, failClaim=claimFailure;
  const client={
    requestPullRequests:async(id,repository)=>{const job={id:'job-'+(++index),status:'pending',updatedAt:new Date().toISOString(),...(repository?{repository}:{})};task.prRequest=job;calls.requests.push(job.id);return job;},
    cancelPullRequests:async()=>{calls.cancelled++;task.prRequest={...task.prRequest,status:'cancelled'};},
    updatePullRequests:async(id,input)=>{
      if(input.action==='claim'&&failClaim){failClaim=false;throw new Error('Pedido ocupado');}
      assert.equal(input.requestId,task.prRequest.id);
      if(input.pullRequests)task.pullRequests=structuredClone(input.pullRequests);
      task.prRequest={...task.prRequest,workerId:input.workerId,status:input.action==='complete'?(input.error?'failed':'done'):input.action==='cancel'?'cancelled':'processing'};
    },
  };
  native.window.showInformationMessage=async message=>{calls.notifications.push(message);return undefined;};
  native.window.showWarningMessage=async(message)=>{calls.notifications.push(message);return message.includes('Reiniciar')?'Reiniciar tentativa':'Fazer push e gerar PR';};
  native.window.showErrorMessage=async message=>{calls.notifications.push(message);};
  native.window.showQuickPick=async(items,options)=>{calls.choices.push({items,options});const name=choices.length>1?choices.shift():choices[0];return items.find(item=>item.branch===name);};
  const controller=new PullRequests(ctx,()=>queue);
  controller.remote=async()=>client;
  controller.github={
    origin:async cwd=>({host:'github.com',owner:'team',name:path.basename(cwd),slug:'github.com/team/'+path.basename(cwd)}),
    baseBranches:async()=>({names:['main','release/next'],defaultBranch:'main'}),
    publish:async(cwd,draft,login,confirm,current)=>{
      calls.publications.push({path:draft.path,base:draft.base,title:draft.title,body:draft.body});
      await current();
      if(failFirst&&publications++===0)throw new Error('gh: Base ref must be a branch');
      return {...draft,url:'https://github.com/team/'+draft.path+'/pull/2',publishedHeadSha:draft.headSha,error:undefined};
    },
  };
  return {controller,task,calls};
}

test('falha permite escolher outro destino e tentar de novo sem gerar textos nem duplicar sucessos',async t=>{
  const f=fixture(t,{failFirst:true,choices:['release/next','main']});
  await f.controller.create(f.task);
  assert.equal(f.task.prRequest.status,'failed');
  assert.equal(f.task.pullRequests[0].base,'release/next');
  await f.controller.create(f.task);
  assert.equal(f.task.prRequest.status,'done');
  assert.deepEqual(f.calls.publications.map(pr=>pr.base),['release/next','main']);
  assert.notEqual(f.calls.requests[0],f.calls.requests[1]);
  assert.equal(f.task.pullRequests[0].body,'Descrição preservada');
  assert.equal(f.task.pullRequests[1].url,'https://github.com/team/web/pull/1');
  assert.equal(f.calls.followUps,0);
  assert.ok(f.calls.choices.every(choice=>choice.options.placeHolder.includes('feature/task')&&choice.options.placeHolder.includes('work')));
});
test('cancelar o seletor não publica e não bloqueia a próxima tentativa',async t=>{
  const f=fixture(t,{choices:[undefined,'main']});
  await f.controller.create(f.task);
  assert.equal(f.calls.publications.length,0);
  assert.match(f.task.pullRequests[0].error,/cancelada/);
  await f.controller.create(f.task);
  assert.equal(f.calls.publications.length,1);
  assert.equal(f.task.prRequest.status,'done');
});
test('nova tentativa pode ser limitada ao repositório com erro',async t=>{
  const f=fixture(t,{otherError:'Outro erro',choices:['main']});
  await f.controller.create(f.task,'api');
  assert.deepEqual(f.calls.publications.map(pr=>pr.path),['api']);
  assert.equal(f.task.pullRequests[1].error,'Outro erro');
  await f.controller.create(f.task,'web');
  assert.deepEqual(f.calls.publications.map(pr=>pr.path),['api','web']);
  assert.equal(f.task.prRequest.status,'done');
});
test('pedido preso pode ser reiniciado explicitamente depois de falha ao assumir',async t=>{
  const f=fixture(t,{claimFailure:true});
  await f.controller.create(f.task);
  assert.equal(f.calls.publications.length,0);
  assert.ok(f.calls.notifications.some(message=>message.includes('Não foi possível iniciar')));
  await f.controller.create(f.task);
  assert.equal(f.calls.cancelled,1);
  assert.equal(f.calls.publications.length,1);
  assert.equal(f.task.prRequest.status,'done');
});

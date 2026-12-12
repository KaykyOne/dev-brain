const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const Module=require('node:module'), original=Module._load;
const vscode={EventEmitter:class{event=()=>({dispose(){}});fire(){}dispose(){}},workspace:{getConfiguration:()=>({get:(_,d)=>d})},commands:{executeCommand:async()=>{}}};
Module._load=function(name,...args){return name==='vscode'?vscode:original.call(this,name,...args)};
const {LocalTaskQueue}=require('../out/queue');
Module._load=original;
const input={title:' Tarefa corrigida ',prompt:' Novas instruções ',agent:'codex',planModel:'planner',execModel:'worker',planFirst:true};
function fixture(t,status){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'task-edit-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const task={id:'task',title:'Original',prompt:'Original',agent:'claude',repoRoot:dir,branchMode:'existing',branch:'feat/task',requestedBranch:'feat/task',status,createdAt:1,attachments:[{name:'print.png'}],logPath:path.join(dir,'run.log'),sessionId:'old-session',plan:'old-plan',error:'Erro anterior',messages:[{role:'agent',content:'Falhou: erro anterior',at:1}]};
 const state={'agentTasks.tasks':[task],'agentTasks.paused':true};
 const q=new LocalTaskQueue({storageUri:{fsPath:dir},globalStorageUri:{fsPath:dir},workspaceState:{get:(k,d)=>state[k]??d,update:async(k,v)=>{state[k]=v}}});
 t.after(()=>q.dispose());return {q,task};
}
for(const status of ['failed','cancelled'])test('edita tarefa '+status+' sem executar nem apagar anexos/log/branch',async t=>{
 const {q,task}=fixture(t,status);await q.edit(task.id,input);
 assert.equal(task.title,'Tarefa corrigida');assert.equal(task.prompt,'Novas instruções');assert.equal(task.execModel,'worker');
 assert.equal(task.status,status);assert.equal(task.branch,'feat/task');assert.equal(task.attachments[0].name,'print.png');
 assert.equal(task.error,'Erro anterior');assert.equal(task.messages.length,1);assert.equal(task.sessionId,undefined);assert.equal(task.plan,undefined);
 await q.retry(task.id);assert.equal(task.status,'queued');assert.equal(task.title,'Tarefa corrigida');assert.equal(task.requestedBranch,'feat/task');
});
test('bloqueia edição de tarefa em execução ou na fila',async t=>{
 const {q,task}=fixture(t,'failed');for(const status of ['running','queued','done']){task.status=status;await assert.rejects(q.edit(task.id,input),/Só é possível editar/);assert.equal(task.title,'Original');}
});
test('edição inválida não altera tarefa parada',async t=>{
 const {q,task}=fixture(t,'failed');await assert.rejects(q.edit(task.id,{...input,prompt:' '}),/instruções/);assert.equal(task.sessionId,'old-session');assert.equal(task.title,'Original');
});

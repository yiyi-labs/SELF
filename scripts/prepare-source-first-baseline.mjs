import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync, lstatSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
const root=process.cwd();
const backups=join(root,'.local-backups');
if(existsSync(backups)&&readdirSync(backups).some(p=>existsSync(join(backups,p,'restore-ledger.json')))){
  console.log('A restore ledger already exists. Refusing a repeated rollback.');
  process.exit(0);
}
const git=(...args)=>execFileSync('git',args,{cwd:root,maxBuffer:64*1024*1024});
const hash=b=>createHash('sha256').update(b).digest('hex');
const head=git('rev-parse','HEAD').toString().trim();
const gitDir=resolve(root,git('rev-parse','--git-dir').toString().trim());
const common=resolve(root,git('rev-parse','--git-common-dir').toString().trim());
if(gitDir!==join(root,'.git')||common!==gitDir||lstatSync(gitDir).isSymbolicLink())throw Error('Shared Git administration');
for(const p of ['MERGE_HEAD','rebase-merge','rebase-apply'])if(existsSync(join(gitDir,p)))throw Error('Unfinished Git operation');
const backup=join(root,'.local-backups',new Date().toISOString().replace(/[:.]/g,'-')+'-before-source-first');
mkdirSync(backup,{recursive:true});
const status=git('status','--porcelain=v2','--untracked-files=all');
writeFileSync(join(backup,'status.txt'),status);
const tracked=git('ls-files','-z').toString().split('\0').filter(Boolean);
const untracked=git('ls-files','--others','--exclude-standard','-z').toString().split('\0').filter(p=>p&&!p.startsWith('.local-backups/'));
const ignored=git('ls-files','--others','--ignored','--exclude-standard','-z').toString().split('\0').filter(Boolean);
const changed=git('diff','HEAD','--name-only','-z').toString().split('\0').filter(Boolean);
const manifest={head,branch:git('branch','--show-current').toString().trim(),tracked,untracked,ignored,files:[],hap:null};
git('diff','--binary','--full-index','--output='+join(backup,'unstaged.patch'));
git('diff','--cached','--binary','--full-index','--output='+join(backup,'staged.patch'));
for(const p of new Set([...changed,...untracked])){
  const source=resolve(root,p);
  if(!source.startsWith(root+'\\'))throw Error('Path outside workspace');
  for(let parent=source;parent!==root;parent=dirname(parent))if(existsSync(parent)&&lstatSync(parent).isSymbolicLink())throw Error('Reparse path '+p);
  const item={path:p,deleted:!existsSync(source)};
  if(!item.deleted){const target=join(backup,'worktree',p);mkdirSync(dirname(target),{recursive:true});copyFileSync(source,target);item.sha256=hash(readFileSync(source));if(hash(readFileSync(target))!==item.sha256)throw Error('Backup mismatch '+p);}
  if(tracked.includes(p)){try{const stage=git('show',':'+p);const target=join(backup,'index',p);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,stage);item.indexSha256=hash(stage);}catch{item.indexAbsent=true;}}
  manifest.files.push(item);
}
const hap=join(root,'entry/build/default/outputs/default/entry-default-signed.hap');
if(existsSync(hap))manifest.hap={bytes:readFileSync(hap).length,sha256:hash(readFileSync(hap))};
writeFileSync(join(backup,'manifest.json'),JSON.stringify(manifest,null,2));
// Only build output belongs to the abandoned run. Caption work and encoder
// diagnostics are unrelated and remain byte-for-byte in the working tree.
const paths=['docs/evidence/hap-build.log','entry/src/main/resources/rawfile/gs-universe.html'].filter(p=>changed.includes(p));
if(git('rev-parse','HEAD').toString().trim()!==head)throw Error('HEAD changed');
for(const item of manifest.files)if(item.sha256&&hash(readFileSync(join(root,item.path)))!==item.sha256)throw Error('Working tree changed during backup');
if(paths.length)git('--literal-pathspecs','restore','--source='+head,'--staged','--worktree','--',...paths);
const ledger={baseHead:head,backup,restored:paths,preserved:changed.filter(p=>!paths.includes(p)),reason:'Prior portrait experiment is committed in current HEAD; no parent rollback authorized.',completedAt:new Date().toISOString()};
writeFileSync(join(backup,'restore-ledger.json'),JSON.stringify(ledger,null,2));
writeFileSync(join(backup,'frozen-files.json'),JSON.stringify(Object.fromEntries(['viewer-gs/main.js','viewer-gs/gs-edit.js','entry/src/main/cpp/ARCameraSession.cpp','entry/src/main/ets/services/LocalFaceGuide.ets'].filter(p=>existsSync(p)).map(p=>[p,hash(readFileSync(p))])),null,2));
console.log(JSON.stringify(ledger,null,2));

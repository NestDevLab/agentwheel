export function childTreeScript(prefix: string): string {
  return `const fs=require('node:fs'),{spawn}=require('node:child_process');
process.on('SIGTERM',()=>{});
fs.writeFileSync(${JSON.stringify(prefix + '.child')},String(process.pid));
spawn(process.execPath,['-e',${JSON.stringify(`const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(${JSON.stringify(prefix + '.grand')},String(process.pid));setInterval(()=>{},1000);`)}],{detached:true,stdio:'ignore'}).unref();
setInterval(()=>{},1000);`;
}

import { domainToASCII, domainToUnicode } from 'node:url';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { corpusUnits } from './_corpus';
const names=[...new Set(corpusUnits().map(u=>normalizeEmojiName(u)).filter(r=>r.ok).map(r=>r.canonical))];
let vsOnly=0, folded=0, rejZwj=0, rejOther=0, keep=0;
const ex:{[k:string]:string[]}={vsOnly:[],folded:[],rejZwj:[],rejOther:[]};
const hx=(s:string)=>[...s].map(c=>c.codePointAt(0)!.toString(16).toUpperCase().padStart(4,'0')).join(' ');
for(const n of names){
  let a=''; try{a=domainToASCII(n+'.emoji');}catch{a='';}
  if(a===''){ if(n.includes('‍')){rejZwj++; if(ex.rejZwj.length<3)ex.rejZwj.push(hx(n));} else {rejOther++; if(ex.rejOther.length<5)ex.rejOther.push(hx(n));} continue; }
  const back=domainToUnicode(a).replace(/\.emoji$/,'');
  if(back===n){keep++;continue;}
  if(back===n.replace(/️/gu,'')){vsOnly++; if(ex.vsOnly.length<3)ex.vsOnly.push(hx(n)+' -> '+hx(back));}
  else {folded++; if(ex.folded.length<6)ex.folded.push(hx(n)+' -> '+hx(back)+' ("'+back+'")');}
}
console.log({total:names.length,keep,vsOnly,folded,rejZwj,rejOther});
for(const k of Object.keys(ex)) console.log(k, ex[k as keyof typeof ex]);

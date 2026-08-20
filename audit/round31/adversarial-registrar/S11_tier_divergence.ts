// R31 S11 — where the CHAIN's unit count and the SIGNER's cluster count disagree
// on a string the chain accepts. The Reveal singles lock (ERR_SINGLE_LOCKED, 427)
// is enforced on the ATTESTED count and the contract's own comment claims "the
// attestation binds the true count, so a single cannot be smuggled in by claiming
// a higher tier" — that binding is `units == emojiCount` against the CHAIN's
// segmenter, not the normalizer's.
import { deployRegistrar, SHIPPED, callCheckName, frozenUnits, hex } from './_h';
import { modelUnitsOf, modelCheckName } from './_model';
import { normalizeEmojiName } from '../../../wrappers/normalization';
function spellings(u: string): string[] {
  const skel=[...u].map(c=>c.codePointAt(0)!).filter(c=>c!==0xFE0F);
  if (skel.length>14) return [];
  const out:string[]=[];
  for(let m=0;m<(1<<skel.length);m++){let s='';for(let i=0;i<skel.length;i++){s+=String.fromCodePoint(skel[i]);if(m&(1<<i))s+='\u{FE0F}';}out.push(s);}
  return out;
}
async function main(){
  const canon=frozenUnits().map(s=>normalizeEmojiName(s)).filter(n=>n.ok).map(n=>n.canonical);
  const hits:{s:string;chain:number;norm:number;canon:string}[]=[];
  for(const u of canon) for(const t of spellings(u)){
    if(Buffer.byteLength(t,'utf8')>110) continue;
    const k=modelUnitsOf(t); if(k<1||k>7) continue;
    if(modelCheckName(t,k)!==0) continue;
    const n=normalizeEmojiName(t);
    if(n.ok && n.emojiCount!==k) hits.push({s:t,chain:k,norm:n.emojiCount,canon:n.canonical});
  }
  console.log(`strings the chain ACCEPTS whose tier disagrees with the signer's: ${hits.length}`);
  const single=hits.filter(h=>h.norm===1&&h.chain>=2);
  console.log(`  of which the signer says TIER 1 (a locked single) and the chain says >= 2: ${single.length}`);
  const A=await deployRegistrar(SHIPPED());
  for(const h of hits.slice(0,20)){
    const a=await callCheckName(A,h.s,h.chain);
    console.log(`  [${hex(h.s).padEnd(36)}] chain=${a.exit} chainUnits=${h.chain} signerCount=${h.norm} signerCanon=[${hex(h.canon)}]`);
  }
}
main();

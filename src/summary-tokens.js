// Unicode-weighted estimates, following Lossless Claw's budgeting approach:
// https://github.com/Martian-Engineering/lossless-claw/blob/e05d8d34b2a44fdef556ce95dd90115b46630200/src/estimate-tokens.ts
// These are planning estimates, not a provider's measured billing tokens.
const eastAsian=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u
let bmpExtra
const getBmpExtra=()=>{
  if(bmpExtra)return bmpExtra
  bmpExtra=new Uint8Array(65536)
  for(let c=128;c<65536;c++){
    if(c>=0xd800&&c<=0xdfff)continue
    if(eastAsian.test(String.fromCharCode(c)))bmpExtra[c]=5
  }
  return bmpExtra
}
const units=char=>{
  if(char.length===1){const c=char.charCodeAt(0);return c<128?1:getBmpExtra()[c]+1}
  return eastAsian.test(char)?6:char.codePointAt(0)>0xffff?8:1
}
const nonAscii=/[^\x00-\x7f]/
export function summaryTokenUnits(text) {
  let total=text.length
  if(!nonAscii.test(text))return total
  const table=getBmpExtra()
  for(let i=0;i<text.length;i++){
    const a=text.charCodeAt(i)
    if(a<128)continue
    if(a>=0xd800&&a<=0xdbff&&i+1<text.length){
      const b=text.charCodeAt(i+1)
      if(b>=0xdc00&&b<=0xdfff){total+=eastAsian.test(text.slice(i,i+2))?4:6;i++;continue}
    }
    total+=table[a]
  }
  return total
}
export function estimateSummaryTokens(text) {return Math.ceil(summaryTokenUnits(text)/4)}
export function takeTokenPrefix(text,budget) {
  let total=0,end=0
  for(const char of text) {
    const next=total+units(char)
    if(next>budget*4)break
    total=next;end+=char.length
  }
  return text.slice(0,end)
}
export function takeTokenSuffix(text,budget) {
  let total=0,start=text.length
  while(start>0) {
    let from=start-1
    const last=text.charCodeAt(from)
    if(last>=0xdc00&&last<=0xdfff&&from>0&&text.charCodeAt(from-1)>=0xd800&&text.charCodeAt(from-1)<=0xdbff)from--
    const next=total+units(text.slice(from,start))
    if(next>budget*4)break
    total=next;start=from
  }
  return text.slice(start)
}

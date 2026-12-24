// Normalize upstream seconds, milliseconds and ISO dates before comparing them.
export function timestampMs(value) {
  if(value===null||value===undefined||value==='')return 0;
  const number=Number(value);
  if(Number.isFinite(number))return number>0?(number>1e11?number:number*1000):0;
  const parsed=Date.parse(String(value));
  return Number.isFinite(parsed)&&parsed>0?parsed:0;
}
export function threadRecencyMs(thread,activity=null) {
  return Math.max(timestampMs(thread?.updatedAt),timestampMs(thread?.createdAt),timestampMs(thread?.lastActivityAt),timestampMs(activity?.lastActivityAt));
}
export function conversationActivityTime(message,receivedAt) {
  const method=message?.method||'',p=message?.params||{};
  const turn=/^turn\/(started|completed|failed|error|interrupted|aborted|cancelled)$/.test(method);
  const item=/^item\/(started|completed)$/.test(method)||(/^item\//.test(method)&&/delta$/i.test(method));
  if(!turn&&!item)return 0; // Heartbeats, status reads and token counters are not conversation activity.
  return timestampMs(p.activityAt)||timestampMs(turn?(method==='turn/started'?p.turn?.startedAt:p.turn?.completedAt):null)||timestampMs(receivedAt);
}
export function compareThreadRecency(a,b,{sortKey='updated_at',sortDirection='desc'}={}) {
  const time=t=>sortKey==='created_at'?timestampMs(t?.createdAt):threadRecencyMs(t);
  const diff=time(b)-time(a);
  const tie=String(a?.id||'')<String(b?.id||'')?-1:String(a?.id||'')>String(b?.id||'')?1:0;
  return (sortDirection==='asc'?-1:1)*(diff||tie);
}
export function externalTurnUpdatedAt(turn) {
  return Math.floor(Math.max(timestampMs(turn?.lastActivityAt),timestampMs(turn?.completedAt),timestampMs(turn?.startedAt))/1000);
}

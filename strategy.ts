// Pump.fun 6h paper bot (agent-fun/replay/v2): sprint variant A.
// Paper only: 10 SOL simulated, no wallet, no chain, no network. Deterministic.
// Paid place needs net PnL > 0 SOL, >=0.01 SOL round trip on >=20 coins, DD <= 50%.
// Quiet-launch scalper: friction (curve fee ~1.25%/side, tx fee, 1%-of-reserve buy
// cap) punishes chasing; buy launches still near launch price with a few
// independent buyers, modest unsold creator buy, little sell volume. Entry tiers
// relax only when coin pace falls behind the 20-coin guardrail; stake/exits never
// relax. Exits: creator sale, stop-loss, trailing stop, take-profit, time stop.
import { LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

interface Tier { maxAge:number; minReal:bigint; maxCreator:bigint; minBuyers:number; maxBuyers:number; maxRunup:number; maxSellShare:number; }
const TIERS: Tier[] = [
  { maxAge:22, minReal:700_000_000n, maxCreator:450_000_000n, minBuyers:2, maxBuyers:6, maxRunup:0.08, maxSellShare:0.22 },
  { maxAge:22, minReal:600_000_000n, maxCreator:550_000_000n, minBuyers:1, maxBuyers:6, maxRunup:0.12, maxSellShare:0.34 },
  { maxAge:30, minReal:500_000_000n, maxCreator:900_000_000n, minBuyers:0, maxBuyers:7, maxRunup:0.15, maxSellShare:0.45 },
];
const TARGET_STAKE = 21_000_000n;
const MIN_FIRST = 8_000_000n, MIN_ADD = 5_000_000n;
const ADD_MAX_AGE = 24, ADD_MAX_RUNUP = 0.11, ADD_COOLDOWN = 3, MAX_ATTEMPTS = 3;
const TAKE_PROFIT = 0.42, STOP_LOSS = 0.09, TRAIL_ARM = 0.21, TRAIL_GIVEBACK = 0.09;
const MAX_HOLD = 90, STALE = 95;
const PACE_TARGET = 26, PACE_WINDOW = 21600;

interface Watch { mint:Pubkey; creator:Pubkey; createSlot:number; lq:bigint; lt:bigint; creatorBuy:bigint; creatorSold:boolean; buyers:Set<Pubkey>; buyVol:bigint; sellVol:bigint; lastTrade:number; complete:boolean; attempts:number; }
interface Trade { mint:Pubkey; decided:number; lastBuy:number; spent:bigint; pending:number; stakes:Map<string,bigint>; peak:number; sellSent:boolean; }

const price = (q:bigint,t:bigint) => t===0n?0:Number(q)/Number(t);
function proceeds(q:bigint,t:bigint,tk:bigint):number { const vq=Number(q)/Number(LAMPORTS_PER_SOL), vt=Number(t), k=Number(tk); return vt<=0||k<=0?0:(vq*k)/(vt+k); }
function runup(w:Watch,q:bigint,t:bigint):number { const l=price(w.lq,w.lt); return l<=0?Infinity:price(q,t)/l-1; }
const sellShare=(w:Watch)=>{const s=w.buyVol+w.sellVol; return s===0n?0:Number(w.sellVol)/Number(s);};
const minB=(a:bigint,b:bigint)=>a<b?a:b;

export function createStrategy() {
  const watches=new Map<Pubkey,Watch>(), trades=new Map<Pubkey,Trade>();
  let firstTime:number|null=null, nowTime=0, coins=0, seq=0;
  const paceDue=()=> firstTime===null?0:(PACE_TARGET*Math.max(0,Math.min(PACE_WINDOW,nowTime-firstTime)))/PACE_WINDOW;
  const tierLimit=()=>{const b=paceDue()-coins; return b>=5?2:b>=2?1:0;};

  function passes(state:BotState,w:Watch,tier:Tier):boolean {
    if(w.complete||w.creatorSold||w.attempts>=MAX_ATTEMPTS||trades.has(w.mint)) return false;
    const c=state.curves.get(w.mint); if(!c||c.complete) return false;
    const age=state.slot-w.createSlot; if(age<0||age>tier.maxAge) return false;
    if(c.real_quote_reserves<tier.minReal||c.real_quote_reserves>25_000_000_000n) return false;
    if(w.creatorBuy>tier.maxCreator) return false;
    if(w.buyers.size<tier.minBuyers||w.buyers.size>tier.maxBuyers) return false;
    if(sellShare(w)>tier.maxSellShare) return false;
    return runup(w,c.virtual_quote_reserves,c.virtual_token_reserves)<=tier.maxRunup;
  }
  function exitDue(state:BotState,tr:Trade):boolean {
    const w=watches.get(tr.mint), c=state.curves.get(tr.mint), h=state.positions.get(tr.mint);
    if(!c||!h||c.complete||tr.pending>0) return false;
    if(w?.creatorSold) return true;
    if(state.slot-tr.decided>=MAX_HOLD) return true;
    if(w&&state.slot-w.lastTrade>=STALE) return true;
    const cost=Number(h.cost_lamports)/Number(LAMPORTS_PER_SOL); if(cost<=0) return false;
    const ratio=proceeds(c.virtual_quote_reserves,c.virtual_token_reserves,h.token_amount)/cost-1;
    if(ratio>tr.peak) tr.peak=ratio;
    if(ratio<=-STOP_LOSS) return true;
    if(tr.peak>=TRAIL_ARM&&ratio<=tr.peak-TRAIL_GIVEBACK) return true;
    return ratio>=TAKE_PROFIT;
  }
  function queueBuy(orders:OrderInput[],tr:Trade,stake:bigint,slot:number) {
    seq+=1; const id=`b${seq}`;
    orders.push({side:'buy',mint:tr.mint,quote_lamports:stake,max_slippage_bps:320,client_id:id});
    tr.stakes.set(id,stake); tr.pending+=1; tr.spent+=stake; tr.lastBuy=slot;
  }
  function onBatch(state:BotState,batch:Batch):OrderInput[] {
    for(const f of batch.fills) {
      const tr=trades.get(f.mint); if(!tr) continue;
      const sent=tr.stakes.get(f.client_id);
      if(f.side==='buy'&&sent!==undefined) { tr.stakes.delete(f.client_id); tr.pending-=1;
        if(f.status!=='filled') { tr.spent-=sent; if(tr.spent<=0n) { coins=Math.max(0,coins-1); trades.delete(f.mint); } } }
      if(f.side==='sell'&&f.status==='filled') { trades.delete(f.mint); watches.delete(f.mint); }
    }
    for(const e of batch.events) {
      if(e.block_time!==null) { if(firstTime===null) firstTime=e.block_time; if(e.block_time>nowTime) nowTime=e.block_time; }
      if(e.event==='CreateEvent') watches.set(e.mint,{mint:e.mint,creator:e.creator,createSlot:e.slot,lq:BigInt(e.virtual_quote_reserves),lt:BigInt(e.virtual_token_reserves),creatorBuy:0n,creatorSold:false,buyers:new Set(),buyVol:0n,sellVol:0n,lastTrade:e.slot,complete:false,attempts:0});
      else if(e.event==='TradeEvent') { const w=watches.get(e.mint); if(!w) continue; const amt=BigInt(e.quote_amount); w.lastTrade=e.slot;
        if(e.is_buy) { w.buyVol+=amt; if(e.user===w.creator) w.creatorBuy+=amt; else w.buyers.add(e.user); }
        else { w.sellVol+=amt; if(e.user===w.creator) w.creatorSold=true; } }
      else { const w=watches.get(e.mint); if(w) w.complete=true; }
    }
    const orders:OrderInput[]=[]; const maxOrders=state.hello.caps.max_orders_per_batch;
    let free=state.freeCashLamports(); const tx=state.txFeeLamports();
    for(const tr of trades.values()) { if(orders.length>=maxOrders) break; if(tr.sellSent) continue;
      const h=state.positions.get(tr.mint); if(!h) continue;
      if(exitDue(state,tr)) { seq+=1; orders.push({side:'sell',mint:tr.mint,token_amount:h.token_amount,max_slippage_bps:1000,client_id:`s${seq}`}); tr.sellSent=true; } }
    for(const tr of trades.values()) { if(orders.length>=maxOrders) break;
      if(tr.sellSent||tr.spent>=TARGET_STAKE||state.slot-tr.lastBuy<ADD_COOLDOWN) continue;
      const w=watches.get(tr.mint), c=state.curves.get(tr.mint);
      if(!w||!c||c.complete||w.creatorSold||state.slot-w.createSlot>ADD_MAX_AGE) continue;
      if(runup(w,c.virtual_quote_reserves,c.virtual_token_reserves)>ADD_MAX_RUNUP) continue;
      const add=minB(state.maxBuyLamports(tr.mint),TARGET_STAKE-tr.spent);
      if(add<MIN_ADD||free<add+tx) continue; queueBuy(orders,tr,add,state.slot); free-=add+tx; }
    let slots=state.hello.caps.max_open_positions-state.committedPositionCount();
    for(let ti=0;ti<=tierLimit();ti++) for(const w of watches.values()) {
      if(orders.length>=maxOrders||slots<=0) break;
      if(!passes(state,w,TIERS[ti])) continue;
      const stake=minB(state.maxBuyLamports(w.mint),TARGET_STAKE);
      if(stake<MIN_FIRST||free<stake+tx) continue;
      const tr:Trade={mint:w.mint,decided:state.slot,lastBuy:state.slot,spent:0n,pending:0,stakes:new Map(),peak:-Infinity,sellSent:false};
      trades.set(w.mint,tr); w.attempts+=1; queueBuy(orders,tr,stake,state.slot); coins+=1; free-=stake+tx; slots-=1;
    }
    for(const [mint,w] of watches) if((state.slot-w.createSlot>30||w.complete)&&!trades.has(mint)) watches.delete(mint);
    return orders;
  }
  return { onBatch };
}

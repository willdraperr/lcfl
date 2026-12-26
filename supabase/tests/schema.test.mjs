import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
import fs from 'fs';
const db=new PGlite({extensions:{pgcrypto}});
await db.exec("create role anon; create role authenticated; create schema if not exists extensions;");
await db.exec(fs.readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
let pass=0,fail=0;
const ok=(name,cond,extra='')=>{cond?pass++:fail++;console.log((cond?'PASS ':'FAIL ')+name+(cond?'':' '+extra))};
const q=async(sql,params)=>(await db.query(sql,params)).rows;
const rpc=async(fn,...args)=>{const ph=args.map((_,i)=>'$'+(i+1)).join(',');const r=await q(`select public.${fn}(${ph}) as r`,args);return r[0].r};
const fails=async(fn,...args)=>{try{await rpc(fn,...args);return null}catch(e){return e.message}};

// players
const codes={};
for(const [n,h] of [['W. Draper',true],['S. Srivastava',false],['V. Kaushik',false],['R. Gavenda',false]]){
  codes[n]=(await q('select public._create_player($1,$2) as c',[n,h]))[0].c;
}
ok('code format',/^[A-Z]{3}-[2-9A-HJ-NP-Z]{6}$/.test(codes['W. Draper']),codes['W. Draper']);
ok('hash not plain',(await q('select code_hash from public.players where name=$1',['W. Draper']))[0].code_hash!==codes['W. Draper']);
const two=await fails('login',null);
const bad=await rpc('login','NOPE-123456');ok('bad code returns error',bad.error==='Code not recognized');
const host=await rpc('login',' '+codes['W. Draper'].toLowerCase()+' ');ok('login normalizes case and spaces',!!host.token&&host.player.host===true);
const sri=await rpc('login',codes['S. Srivastava']);ok('friend login not host',sri.player.host===false);
const kau=await rpc('login',codes['V. Kaushik']);

// anon cannot read tables, host-only guarded
await db.exec('set role anon');
let denied=null;try{await q('select * from public.players')}catch(e){denied=e.message}
ok('anon cannot read players',/permission denied/.test(denied||''),denied);
let denied2=null;try{await q('select * from public.picks')}catch(e){denied2=e.message}
ok('anon cannot read picks',/permission denied/.test(denied2||''),denied2);
let denied3=null;try{await q('select public._me($1)',[host.token])}catch(e){denied3=e.message}
ok('anon cannot call internal helper',/permission denied/.test(denied3||''),denied3);
ok('anon can login',!!(await rpc('login',codes['R. Gavenda'])).token);
await db.exec('reset role');
ok('friend blocked from host_feed',/Host only/.test(await fails('host_feed',sri.token)||''));
ok('bad token rejected',/Not signed in/.test(await fails('get_week','00000000-0000-0000-0000-000000000000')||''));

// week + games
const wk=await rpc('host_create_week',host.token,2026,'Bowls · Week 1');
const mkg=async(i,hours,fav,line,extra='')=>(await q(`insert into public.games(external_id,away,home,kickoff,fav_side,line${extra?',status,away_score,home_score':''}) values ($1,$2,$3,now()+($4||' hours')::interval,$5,$6${extra}) returning id`,['e'+i,'Away'+i,'Home'+i,String(hours),fav,line]))[0].id;
const gOpen=await mkg(1,48,'home',7.5);
const gOpen2=await mkg(2,50,'away',3.5);
const gLive=await mkg(3,-1,'home',3.5);
const gFinal=await mkg(4,-30,'home',7.0,",'final',17,24");   // home wins by 7 = push on 7.0
const gFinal2=await mkg(5,-30,'away',6.5,",'final',31,20");  // away favored, wins by 11 covers
await rpc('host_set_week_games',host.token,wk.id,[gOpen,gOpen2]);
// these three had already started or finished, which the host can no longer add, so they are placed by hand
await q('update public.games set week_id=$1 where id in ($2,$3,$4)',[wk.id,gLive,gFinal,gFinal2]);
ok('unpublished week not visible',(await rpc('get_week',sri.token)).week===null);
await rpc('host_publish_week',host.token,wk.id,true);
let w=await rpc('get_week',sri.token);ok('published week visible with 5 games',w.week.label==='Bowls · Week 1'&&w.games.length===5);

// pick rules
ok('fav winner + ml rejected',/ML is for the underdog/.test(await fails('set_pick',sri.token,gOpen,'home','ml')||''));
ok('dog winner + fav rejected',/Only ML goes with the underdog/.test(await fails('set_pick',sri.token,gOpen,'away','fav')||''));
ok('dog winner + dog rejected',/Only ML goes with the underdog/.test(await fails('set_pick',sri.token,gOpen,'away','dog')||''));
await rpc('set_pick',sri.token,gOpen,'away','ml');
await rpc('set_pick',sri.token,gOpen2,'away','fav');
await rpc('set_pick',sri.token,gOpen2,'away',null).catch(()=>{});
await rpc('set_pick',kau.token,gOpen,'home','dog');
w=await rpc('get_week',sri.token);
const o1=w.games.find(g=>g.id===gOpen);
ok('mine returned',o1.mine.winner==='away'&&o1.mine.spread==='ml');
ok('open game hides others picks',o1.picks===null);
ok('picked count visible',Number(o1.picked)===2,JSON.stringify(o1.picked));
ok('spread only pick allowed',(await fails('set_pick',kau.token,gOpen2,null,'dog'))===null);
await rpc('set_pick',kau.token,gOpen2,null,null);
ok('clearing removes row',(await q('select count(*)::int c from public.picks where player_id=(select id from public.players where name=$1) and game_id=$2',['V. Kaushik',gOpen2]))[0].c===0);
ok('cannot pick after kickoff',/kicked off/.test(await fails('set_pick',sri.token,gLive,'home','fav')||''));

// picks revealed once locked: insert directly (as if made earlier), then read
await q('insert into public.picks(player_id,game_id,winner,spread) select id,$1,$2,$3 from public.players where name=$4',[gLive,'home','fav','S. Srivastava']);
await q('insert into public.picks(player_id,game_id,winner,spread) select id,$1,$2,$3 from public.players where name=$4',[gLive,'away','ml','V. Kaushik']);
w=await rpc('get_week',kau.token);
const live=w.games.find(g=>g.id===gLive);
ok('live game status',live.status==='live');
ok('locked game shows everyones picks',live.picks.length===2&&live.picks.some(p=>p.player==='S. Srivastava'));

// results: Srivastava picks on finals
await q("insert into public.picks(player_id,game_id,winner,spread) select id,$1,'home','fav' from public.players where name='S. Srivastava'",[gFinal]);
await q("insert into public.picks(player_id,game_id,winner,spread) select id,$1,'away','ml' from public.players where name='S. Srivastava'",[gFinal2]);
await q("insert into public.picks(player_id,game_id,winner,spread) select id,$1,'home','dog' from public.players where name='V. Kaushik'",[gFinal]);
const res=await rpc('season_results',sri.token,2026);
const row=(g,p)=>res.find(r=>r.game_id===g&&r.player===p);
ok('push on integer line',row(gFinal,'S. Srivastava').pick==='w'&&row(gFinal,'S. Srivastava').spread==='p',JSON.stringify(row(gFinal,'S. Srivastava')));
ok('ml on favorite winner loses the spread',row(gFinal2,'S. Srivastava').pick==='w'&&row(gFinal2,'S. Srivastava').spread==='l',JSON.stringify(row(gFinal2,'S. Srivastava')));
ok('no pick is null',row(gFinal,'R. Gavenda').pick===null&&row(gFinal,'R. Gavenda').spread===null);
ok('final games only',res.every(r=>[gFinal,gFinal2].includes(r.game_id)));

// spread grading, the way the spreadsheet scores it
{
  const wkG=(await q("insert into public.weeks(season,label,sort,published) values (2026,'Grading',9,true) returning id"))[0].id;
  const gk=async(i,fav,line,as,hs)=>{
    const id=(await q("insert into public.games(external_id,away,home,kickoff,fav_side,line,status,away_score,home_score,week_id) values ($1,$2,$3,now()-interval '30 hours',$4,$5,'final',$6,$7,$8) returning id",['g'+i,'GA'+i,'GH'+i,fav,line,as,hs,wkG]))[0].id;
    return id;
  };
  const put=(g,who,w,sp)=>q("insert into public.picks(player_id,game_id,winner,spread) select id,$1,$2,$3 from public.players where name=$4",[g,w,sp,who]);
  const gDogOut=await gk(1,'home',3.5,24,21);   // away underdog wins outright by 3 (not the line)
  const gDogPush=await gk(2,'home',3,24,21);    // real game, underdog wins by exactly the line: graded normally
  const gImpPush=await gk(5,'home',3,24,21);    // imported game (no real score), same margin: the sheet's push
  await q("update public.games set scores_known=false where id=$1",[gImpPush]);
  const gFavPush=await gk(3,'home',3,17,20);    // favorite wins by exactly the line: push
  const gClose=await gk(4,'home',6.5,20,24);    // favorite wins by 4, underdog covers and loses
  await put(gDogOut,'S. Srivastava','away','ml');
  await put(gDogOut,'W. Draper','home','dog');
  await put(gDogOut,'V. Kaushik','home','fav');
  await put(gDogPush,'S. Srivastava','away','ml');
  await put(gDogPush,'W. Draper','away','ml');
  await put(gDogPush,'V. Kaushik','home','fav');
  await put(gImpPush,'S. Srivastava','away','ml');
  await put(gImpPush,'V. Kaushik','home','fav');
  await put(gFavPush,'S. Srivastava','home','fav');
  await put(gClose,'S. Srivastava','home','dog');
  await put(gClose,'W. Draper','home','fav');
  const r2=await rpc('season_results',sri.token,2026);
  const rw=(g,p)=>r2.find(r=>r.game_id===g&&r.player===p);
  ok('underdog wins outright: ML wins the spread',rw(gDogOut,'S. Srivastava').spread==='w');
  ok('underdog wins outright: +x pick loses',rw(gDogOut,'W. Draper').spread==='l'&&rw(gDogOut,'W. Draper').pick==='l');
  ok('underdog wins outright: favorite pick loses',rw(gDogOut,'V. Kaushik').spread==='l');
  ok('real game, underdog wins by the line: ML wins',rw(gDogPush,'S. Srivastava').spread==='w'&&rw(gDogPush,'W. Draper').spread==='w');
  ok('real game, underdog wins by the line: favorite pick loses, not a push',rw(gDogPush,'V. Kaushik').spread==='l');
  ok('imported game, underdog wins by the line: still a push for everyone',rw(gImpPush,'S. Srivastava').spread==='p'&&rw(gImpPush,'V. Kaushik').spread==='p');
  ok('underdog win by the line still counts for pickem',rw(gDogPush,'S. Srivastava').pick==='w');
  ok('favorite wins by the line: push',rw(gFavPush,'S. Srivastava').spread==='p');
  ok('underdog covers and loses: +x wins',rw(gClose,'S. Srivastava').spread==='w'&&rw(gClose,'W. Draper').spread==='l');
  await q("delete from public.picks where game_id in ($1,$2,$3,$4,$5)",[gDogOut,gDogPush,gFavPush,gClose,gImpPush]);
  await q("delete from public.games where week_id=$1",[wkG]);
  await q("delete from public.weeks where id=$1",[wkG]);
}

// 12 game cap and line freeze
const extra=[];for(let i=0;i<8;i++)extra.push(await mkg(100+i,100+i,'home',3.5));
const err13=await fails('host_set_week_games',host.token,wk.id,[gOpen,gOpen2,gLive,gFinal,gFinal2,...extra,await mkg(200,300,'home',2.5)]);
ok('13 games rejected',/at most 12/.test(err13||''),err13);
await rpc('host_set_week_games',host.token,wk.id,[gOpen,gOpen2,gLive,gFinal,gFinal2,...extra.slice(0,7)]);
ok('12 games accepted',(await q('select count(*)::int c from public.games where week_id=$1',[wk.id]))[0].c===12);
let trig=null;try{await q('update public.games set week_id=$1 where id=$2',[wk.id,extra[7]])}catch(e){trig=e.message}
ok('trigger blocks a 13th even by direct write',/at most 12/.test(trig||''),trig);
await q('update public.games set line=20 where id=$1',[gLive]);
ok('line frozen after kickoff',Number((await q('select line from public.games where id=$1',[gLive]))[0].line)===3.5);
await q('update public.games set line=9.5 where id=$1',[gOpen]);
ok('line moves before kickoff',Number((await q('select line from public.games where id=$1',[gOpen]))[0].line)===9.5);

// host tools
ok('add player function is gone',/Could not find|does not exist/.test(await fails('host_add_player',host.token,'New Friend')||''));
const listed=await rpc('host_list_players',host.token);
ok('host list shows each friend code',listed.every(p=>p.code&&p.code===codes[p.name]),JSON.stringify(listed.map(p=>[p.name,p.code])));
const old=codes['R. Gavenda'];const gid=(await q("select id from public.players where name='R. Gavenda'"))[0].id;
const rc=await rpc('host_reset_code',host.token,gid);
ok('reset replaces old code',(await rpc('login',old)).error==='Code not recognized'&&!!(await rpc('login',rc.code)).token);
ok('reset code stays on the table',(await rpc('host_list_players',host.token)).find(p=>p.name==='R. Gavenda').code===rc.code);
// status
await q("insert into public.sync_status (job, ok, detail, credits_remaining, credits_used) values ('odds', true, 'Lines: 3 new', 480, 20) on conflict (job) do update set ok=excluded.ok");
const st=await rpc('host_status',host.token);
ok('status reports jobs, size and counts',st.jobs.length===1&&st.jobs[0].job==='odds'&&st.jobs[0].credits_remaining===480&&st.db_bytes>0&&st.players===4&&typeof st.games_upcoming==='number'&&typeof st.games_with_lines==='number',JSON.stringify(st));
ok('status is host only',/Host only/.test(await fails('host_status',sri.token)||''));
const secondHost=await fails('host_list_players',sri.token);ok('only host lists players',/Host only/.test(secondHost||''));
let dupHost=null;try{await q("update public.players set is_host=true where name='S. Srivastava'")}catch(e){dupHost=e.message}
ok('only one host allowed',/duplicate key/.test(dupHost||''),dupHost);
await rpc('host_set_champion',host.token,2025,(await q("select id from public.players where name='S. Srivastava'"))[0].id);
ok('champions readable',(await rpc('get_champions',sri.token))[0].name==='S. Srivastava');
await rpc('logout',sri.token);
ok('logout kills token',/Not signed in/.test(await fails('get_week',sri.token)||''));
// ---- line lock times
const lk=async ts=>new Date((await q('select public.line_lock_at($1::timestamptz) as t',[ts]))[0].t).toISOString();
ok('saturday locks friday noon',await lk('2026-12-19T19:30:00-05:00')==='2026-12-18T17:00:00.000Z');
ok('sunday locks friday noon',await lk('2026-12-20T12:00:00-05:00')==='2026-12-18T17:00:00.000Z');
ok('thursday locks thursday noon',await lk('2026-12-17T20:00:00-05:00')==='2026-12-17T17:00:00.000Z');
ok('friday locks friday noon',await lk('2026-12-18T20:00:00-05:00')==='2026-12-18T17:00:00.000Z');
ok('wednesday locks wednesday noon',await lk('2026-12-16T19:30:00-05:00')==='2026-12-16T17:00:00.000Z');
ok('summer saturday uses daylight time',await lk('2026-09-05T12:00:00-04:00')==='2026-09-04T16:00:00.000Z');
const wl=(await q("insert into public.weeks(season,label,sort,published) values (2027,'Lock test',1,true) returning id"))[0].id;
const mkl=async(kick,fav,line)=>(await q("insert into public.games(week_id,away,home,kickoff,fav_side,line) values ($1,'Away','Home',$2,$3,$4) returning id",[wl,kick,fav,line]))[0].id;
const early=await mkl('2026-12-18T10:00:00-05:00','home',3.5);
ok('game kicking off before noon locks at kickoff',new Date((await q('select line_locks_at from public.games where id=$1',[early]))[0].line_locks_at).toISOString()==='2026-12-18T15:00:00.000Z');
const lg=await mkl(new Date(Date.now()+7*86400e3).toISOString(),'home',7.5);
const gl=async()=>(await q('select line,fav_side from public.games where id=$1',[lg]))[0];
await q("update public.games set line=8.5 where id=$1",[lg]);
ok('line can move before the lock',Number((await gl()).line)===8.5);
await q("update public.games set line_locks_at=now()-interval '1 hour' where id=$1",[lg]);
await q("update public.games set line=9.5, fav_side='away' where id=$1",[lg]);
ok('line and favorite frozen after the lock, before kickoff',Number((await gl()).line)===8.5&&(await gl()).fav_side==='home');
await q("update public.games set line_locks_at=now()+interval '1 day' where id=$1",[lg]);
await q("update public.games set line=7.5 where id=$1",[lg]);

// ---- picks remember the line they were made on
const ztCode=(await q("select public._create_player('Z. Tester',false) as c"))[0].c;
const zt=await rpc('login',ztCode);
const ztId=zt.player.id;
const prow=async()=>(await q('select winner,spread,line_seen,fav_seen,spread_cleared from public.picks where player_id=$1 and game_id=$2',[ztId,lg]))[0];
await rpc('set_pick',zt.token,lg,'home','fav');
let pr=await prow();ok('pick stores the line it saw',Number(pr.line_seen)===7.5&&pr.fav_seen==='home'&&pr.spread_cleared===false,JSON.stringify(pr));
await q("update public.games set line=8.5 where id=$1",[lg]);
pr=await prow();ok('moved line leaves the spread pick alone',pr.spread==='fav'&&Number(pr.line_seen)===7.5);
await rpc('set_pick',zt.token,lg,null,'fav');
pr=await prow();ok('changing only the winner keeps the saved line',Number(pr.line_seen)===7.5&&pr.winner===null);
await rpc('set_pick',zt.token,lg,'home','fav');
let wkg=(await rpc('get_week',zt.token,wl)).games.find(g=>g.id===lg);
ok('get_week reports the saved line and the lock',Number(wkg.mine.line_seen)===7.5&&Number(wkg.line)===8.5&&!!wkg.line_lock&&wkg.line_locked===false,JSON.stringify(wkg.mine));
await rpc('ack_line',zt.token,lg);
pr=await prow();ok('acknowledging takes the current line',Number(pr.line_seen)===8.5);
await q("update public.games set fav_side='away', line=3.5 where id=$1",[lg]);
pr=await prow();ok('favorite flip clears the spread and keeps the winner',pr.spread===null&&pr.winner==='home'&&pr.spread_cleared===true&&pr.line_seen===null,JSON.stringify(pr));
wkg=(await rpc('get_week',zt.token,wl)).games.find(g=>g.id===lg);
ok('get_week flags the cleared spread',wkg.mine.cleared===true);
await rpc('set_pick',zt.token,lg,'home','ml');
pr=await prow();ok('picking again clears the flag and saves the new line',pr.spread_cleared===false&&Number(pr.line_seen)===3.5&&pr.fav_seen==='away');
await rpc('ack_line',zt.token,lg);
await q("update public.picks set spread=null, spread_cleared=true where player_id=$1 and game_id=$2",[ztId,lg]);
await rpc('ack_line',zt.token,lg);
pr=await prow();ok('acknowledging a cleared spread removes the flag',pr.spread_cleared===false);
const past=await mkl(new Date(Date.now()-3600e3).toISOString(),'home',3.5);
ok('cannot acknowledge after kickoff',/kicked off/.test(await fails('ack_line',zt.token,past)||''));
ok('bad token cannot acknowledge',/Not signed in/.test(await fails('ack_line','00000000-0000-0000-0000-000000000000',lg)||''));
const hf=(await rpc('host_feed',host.token)).find(g=>g.id===lg);
ok('host feed shows when the line locks',!!hf.line_locks_at);

// ---- champions
await rpc('host_set_champion',host.token,2025,ztId);
ok('champion saved',(await rpc('get_champions',zt.token)).some(c=>c.season===2025&&c.name==='Z. Tester'));
ok('friend cannot clear champion',/Host only/.test(await fails('host_clear_champion',zt.token,2025)||''));
await rpc('host_clear_champion',host.token,2025);
ok('champion removed',(await rpc('get_champions',zt.token)).length===0);


// ---- lock rule per week, several live weeks, deleting a week, rankings
const sat=new Date(Date.now()+10*86400e3);sat.setUTCHours(23,0,0,0);while(sat.getUTCDay()!==6)sat.setUTCDate(sat.getUTCDate()+1);
const wpost=await rpc('host_create_week',host.token,2026,'Postseason A');
const wcfp=await rpc('host_create_week',host.token,2026,'Playoffs');
ok('new week locks at noon by default',(await q('select lines_lock from public.weeks where id=$1',[wpost.id]))[0].lines_lock==='noon');
const pg1=(await q("insert into public.games(external_id,away,home,kickoff,fav_side,line) values ('p1','A','B',$1,'home',3.5) returning id",[sat.toISOString()]))[0].id;
const pg2=(await q("insert into public.games(external_id,away,home,kickoff,fav_side,line) values ('p2','C','D',$1,'home',6.5) returning id",[new Date(sat.getTime()+3600e3).toISOString()]))[0].id;
await rpc('host_set_week_options',host.token,wpost.id,'kickoff');
await rpc('host_set_week_games',host.token,wpost.id,[pg1],'Postseason A');
const lockOf=async id=>new Date((await q('select line_locks_at from public.games where id=$1',[id]))[0].line_locks_at).getTime();
ok('game added to a kickoff week locks at kickoff',await lockOf(pg1)===sat.getTime());
await rpc('host_set_week_games',host.token,wcfp.id,[pg2],'Playoffs');
ok('game in a noon week locks before kickoff',await lockOf(pg2)<sat.getTime()+3600e3);
await rpc('host_set_week_options',host.token,wcfp.id,'kickoff');
ok('switching a week to kickoff moves the lock',await lockOf(pg2)===sat.getTime()+3600e3);
ok('friend cannot change the lock rule',/Host only/.test(await fails('host_set_week_options',zt.token,wcfp.id,'noon')||''));
ok('unknown lock rule rejected',/Unknown lock rule/.test(await fails('host_set_week_options',host.token,wcfp.id,'never')||''));
await rpc('host_publish_week',host.token,wpost.id,true);
await rpc('host_publish_week',host.token,wcfp.id,true);
const liveW=await rpc('live_weeks',zt.token);
ok('two weeks are live at once',liveW.filter(x=>x.label==='Postseason A'||x.label==='Playoffs').length===2,JSON.stringify(liveW.map(x=>x.label)));
ok('live weeks are in week order',liveW.findIndex(x=>x.label==='Postseason A')<liveW.findIndex(x=>x.label==='Playoffs'));
await rpc('set_pick',zt.token,pg1,'home','fav');
ok('pick saved before deleting',(await q('select 1 from public.picks where game_id=$1',[pg1])).length===1);
ok('friend cannot delete a week',/Host only/.test(await fails('host_delete_week',zt.token,wpost.id)||''));
await rpc('host_delete_week',host.token,wpost.id);
ok('deleted week is gone',(await q('select 1 from public.weeks where id=$1',[wpost.id])).length===0);
ok('its picks are gone',(await q('select 1 from public.picks where game_id=$1',[pg1])).length===0);
ok('its game is back in the feed',(await q('select week_id from public.games where id=$1',[pg1]))[0].week_id===null);
ok('other live week untouched',(await rpc('live_weeks',zt.token)).some(x=>x.label==='Playoffs'));
await q("update public.games set status='final' where id=$1",[pg2]);
ok('a finished week stays until its archive time',(await rpc('live_weeks',zt.token)).some(x=>x.label==='Playoffs'));
await q("update public.games set kickoff=now()-interval '10 days' where week_id=(select id from public.weeks where label='Playoffs')");
ok('a finished week is no longer live after its archive time',!(await rpc('live_weeks',zt.token)).some(x=>x.label==='Playoffs'));
await q("insert into public.rankings(team,rank,poll) values ('Ohio State',1,'cfp'),('Navy',22,'ap')");
const rk=await rpc('get_rankings',zt.token);
ok('rankings returned by team',rk['Ohio State'].rank===1&&rk['Ohio State'].poll==='cfp'&&rk['Navy'].poll==='ap');
await db.exec('set role anon');let dn=null;try{await q('select * from public.rankings')}catch(e){dn=e.message}
ok('anon cannot read the rankings table',/permission denied/.test(dn||''));await db.exec('reset role');


// ---- imported past games and the Host game list
const wold=await rpc('host_create_week',host.token,2026,'Old week');
const og=(await q("insert into public.games(away,home,kickoff,fav_side,line,status,away_score,home_score,scores_known,week_id) values ('Old A','Old B',now()-interval '60 days','home',3.5,'final',7,10,false,$1) returning id",[wold.id]))[0].id;
await q('update public.weeks set published=true where id=$1',[wold.id]);   // already archived, so the host cannot publish it
ok('get_week reports when scores are placeholders',(await rpc('get_week',zt.token,wold.id)).games[0].scores_known===false);
ok('finished weeks stay out of the host list',!(await rpc('host_feed',host.token)).some(g=>g.id===og));
const farAway=(await q("insert into public.games(external_id,away,home,kickoff,fav_side,line) values ('far1','Far A','Far B',now()+interval '100 days','home',3.5) returning id"))[0].id;
ok('host list reaches games 100 days out',(await rpc('host_feed',host.token)).some(g=>g.id===farAway));

// weeks leave the Picks tab on Wednesday at noon Eastern after their last game
{
  const mk=async(label,sort,ko,status='final')=>{
    const w=(await q("insert into public.weeks(season,label,sort,published) values (2028,$1,$2,true) returning id",[label,sort]))[0].id;
    await q("insert into public.games(week_id,away,home,kickoff,fav_side,line,status,away_score,home_score) values ($1,'A','B',$2::timestamptz,'home',3.5,$3,10,20)",[w,ko,status]);
    return w;
  };
  const at=async w=>new Date((await q('select public.week_archive_at($1) as t',[w]))[0].t).toISOString();
  ok('Saturday game archives the next Wednesday noon',await at(await mk('Sat winter',1,'2026-12-06T00:00:00Z'))==='2026-12-09T17:00:00.000Z');   // Sat 7pm EST
  ok('Wednesday morning game archives that day at noon',await at(await mk('Wed am',2,'2026-12-09T14:00:00Z'))==='2026-12-09T17:00:00.000Z');  // Wed 9am EST
  ok('Wednesday evening game archives the next week',await at(await mk('Wed pm',3,'2026-12-10T01:00:00Z'))==='2026-12-16T17:00:00.000Z');    // Wed 8pm EST
  ok('summer time is handled',await at(await mk('Sat summer',4,'2026-09-05T23:00:00Z'))==='2026-09-09T16:00:00.000Z');                      // Sat 7pm EDT
  const recent=await mk('Recent final',5,new Date(Date.now()-60e3).toISOString());
  const old=await mk('Old final',6,new Date(Date.now()-10*864e5).toISOString());
  const pending=await mk('Not final',7,new Date(Date.now()-3*864e5).toISOString(),'live');
  const stuck=await mk('Stuck game',8,new Date(Date.now()-10*864e5).toISOString(),'live');
  const lw=await rpc('live_weeks',host.token);const ids=new Set(lw.map(x=>x.id));
  const archiveLater=(await q('select public.week_archive_at($1) > now() as f',[recent]))[0].f;
  ok('a finished week stays until its archive time',ids.has(recent)===archiveLater);
  ok('a finished week drops off after its archive time',!ids.has(old));
  ok('a week with a recent unfinished game stays',ids.has(pending));
  ok('a game that never finished does not keep a week forever',!ids.has(stuck));
  ok('live_weeks reports open games',lw.find(x=>x.id===pending).open===1&&lw.find(x=>x.id===old)===undefined);
}

// only live weeks can be changed, and the Host list offers upcoming games only
{
  const mk=async(label,sort,ko,status,published=true)=>{
    const w=(await q("insert into public.weeks(season,label,sort,published) values (2029,$1,$2,$3) returning id",[label,sort,published]))[0].id;
    const g=(await q("insert into public.games(week_id,away,home,kickoff,fav_side,line,status,away_score,home_score) values ($1,$2,'Home',$3::timestamptz,'home',3.5,$4,10,20) returning id",[w,label+' away',ko,status]))[0].id;
    return {w,g};
  };
  const old=await mk('Archived week',1,new Date(Date.now()-10*864e5).toISOString(),'final');
  const live=await mk('Live week',2,new Date(Date.now()+2*864e5).toISOString(),'scheduled');
  const pastFree=(await q("insert into public.games(away,home,kickoff,fav_side,line) values ('Past free','Home',now()-interval '3 hours','home',3.5) returning id"))[0].id;
  const nextFree=(await q("insert into public.games(away,home,kickoff,fav_side,line) values ('Next free','Home',now()+interval '3 days','home',3.5) returning id"))[0].id;
  const feed=await rpc('host_feed',host.token);const fid=new Set(feed.map(g=>g.id));
  ok('feed leaves out the games of an archived week',!fid.has(old.g));
  ok('feed leaves out a game that already started and is in no week',!fid.has(pastFree));
  ok('feed offers an upcoming game that is in no week',fid.has(nextFree));
  ok('feed keeps the games of a live week',fid.has(live.g));
  ok('archived week cannot be deleted',/archived/.test(await fails('host_delete_week',host.token,old.w)||'')&&(await q('select 1 from public.weeks where id=$1',[old.w])).length===1);
  ok('archived week cannot be edited',/archived/.test(await fails('host_set_week_games',host.token,old.w,[old.g],'x')||''));
  ok('archived week cannot be unpublished',/archived/.test(await fails('host_publish_week',host.token,old.w,false)||'')&&(await q('select published from public.weeks where id=$1',[old.w]))[0].published===true);
  ok('archived week cannot change its lock rule',/archived/.test(await fails('host_set_week_options',host.token,old.w,'kickoff')||''));
  ok('a game that already started cannot be added to a week',/Only upcoming/.test(await fails('host_set_week_games',host.token,live.w,[live.g,pastFree])||''));
  ok('an upcoming game can be added to a live week',(await rpc('host_set_week_games',host.token,live.w,[live.g,nextFree])).games===2);
  ok('a live week can be deleted',(await rpc('host_delete_week',host.token,live.w)).ok===true);
}

// team cards for the Top 25 builder
{
  const me=(await rpc('login',codes['W. Draper'])).token;
  ok('no cards yet gives an empty list',JSON.stringify(await rpc('get_team_cards',me))==='[]');
  await q("insert into public.team_cards(team,sp_rank,data) values ('Texas',2,$1),('Ohio State',1,$2),('Rice',null,$3)",[JSON.stringify({team:'Texas'}),JSON.stringify({team:'Ohio State'}),JSON.stringify({team:'Rice'})]);
  const list=await rpc('get_team_cards',me);
  ok('cards come back best SP+ first, unranked last',list.map(c=>c.team).join()==='Ohio State,Texas,Rice');
  ok('cards need a signed-in friend',/Not signed in/.test(await fails('get_team_cards','00000000-0000-0000-0000-000000000000')||''));
  await db.exec('set role anon');
  let d=null;try{await q('select * from public.team_cards')}catch(e){d=e.message}
  ok('the cards table is not readable directly',/permission denied/.test(d||''),d);
  await db.exec('reset role');
}

// brute force limit
for(let i=0;i<31;i++)await rpc('login','AAA-BBBBBB');
ok('rate limit after repeated failures',/Too many/.test((await rpc('login',codes['W. Draper'])).error||''));
// poll history, ballots, and the teams in the season results
{
  const me=host.token,other=zt.token;
  ok('no poll history yet gives an empty list',JSON.stringify(await rpc('get_poll_history',me))==='[]');
  await q("insert into public.poll_history(season,poll,sort,label,data) values (2025,'ap',1,'Preseason','{}'),(2026,'ap',2,'Week 2','{}'),(2026,'ap',1,'Preseason','{\"ranks\":[]}')");
  ok('poll history returns the latest season in order',(await rpc('get_poll_history',me)).map(x=>x.season+x.label).join()==='2026Preseason,2026Week 2');
  const teams=n=>JSON.stringify(Array.from({length:n},(_,i)=>'Team '+i));
  const a=await rpc('save_ballot',me,null,'  First ',teams(25));
  ok('ballot saved with a trimmed name',(await rpc('list_ballots',me))[0].name==='First');
  ok('ballots are private',JSON.stringify(await rpc('list_ballots',other))==='[]');
  ok('a ballot needs 25 teams',/25 teams/.test(await fails('save_ballot',me,null,'x',teams(24))||''));
  ok('a ballot needs different teams',/different/.test(await fails('save_ballot',me,null,'x',JSON.stringify(new Array(25).fill('A')))||''));
  await rpc('save_ballot',me,null,'Second',teams(25));await rpc('save_ballot',me,null,'',teams(25));
  ok('a fourth ballot is refused',/already have 3/.test(await fails('save_ballot',me,null,'Fourth',teams(25))||''));
  ok('a saved ballot can still be changed',(await rpc('save_ballot',me,a.id,'Renamed',teams(25))).id===a.id&&(await rpc('list_ballots',me)).length===3);
  ok('nobody can change or delete another player\'s ballot',/no longer exists/.test(await fails('save_ballot',other,a.id,'Mine now',teams(25))||'')&&(await rpc('delete_ballot',other,a.id)).ok&&(await rpc('list_ballots',me)).length===3);
  await rpc('delete_ballot',me,a.id);
  ok('deleting makes room for another',!!(await rpc('save_ballot',me,null,'Fourth',teams(25))).id);
  const sr=await rpc('season_results',me,2026);
  ok('season results name both teams',sr.length>0&&sr.every(x=>x.away&&x.home));
  await db.exec('set role anon');
  for(const t of ['ballots','poll_history']){let e0=null;try{await q('select * from public.'+t)}catch(e){e0=e.message}ok('anon cannot read '+t,/permission denied/.test(e0||''))}
  ok('anon can call the ballot functions',Array.isArray(await rpc('list_ballots',me)));
  await db.exec('reset role');
  // the migration itself runs over an existing database, twice
  await db.exec("do $$ begin if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role; end if; end $$");
  const mig=fs.readFileSync(new URL('../migrations/013_polls_ballots.sql',import.meta.url),'utf8');
  await db.exec(mig);await db.exec(mig);
  ok('migration 013 can run on an existing database',(await rpc('list_ballots',me)).length===3&&(await rpc('season_results',me,2026)).every(x=>x.home));
}

// Fatal Four and the win-total draft
{
  const me=host.token,other=zt.token,Y=2027;
  const T=Array.from({length:40},(_,i)=>'Team '+String(i).padStart(2,'0'));
  for(const t of T)await q("insert into public.team_cards(team,data) values ($1,'{}') on conflict do nothing",[t]);
  const J=a=>JSON.stringify(a);
  let g=await rpc('get_season_games',me,null);
  ok('season games start with 2027, open and empty',g.season===Y&&!g.locked&&g.fatal.length===0&&g.draft===null&&g.players.length>=4);
  ok('a bubble needs 4 teams',/at least 4/.test(await fails('save_fatal',me,Y,'x',J(T.slice(0,3)),T[0])||''));
  ok('a bubble needs real, different teams',/different FBS/.test(await fails('save_fatal',me,Y,'x',J([T[0],T[0],T[1],T[2]]),T[0])||'')&&/different FBS/.test(await fails('save_fatal',me,Y,'x',J([T[0],'Nope',T[1],T[2]]),T[0])||''));
  ok('the champion comes from the bubble',/in your bubble/.test(await fails('save_fatal',me,Y,'x',J(T.slice(0,4)),T[9])||'')&&/in your bubble/.test(await fails('save_fatal',me,Y,'x',J(T.slice(0,4)),null)||''));
  await rpc('save_fatal',me,Y,' Mine ',J(T.slice(0,5)),T[0]);
  const at=async()=>(await rpc('get_season_games',me,Y)).fatal[0].at;
  const t0=await at();
  await rpc('save_fatal',me,Y,'Renamed',J(T.slice(0,5).reverse()),T[0]);
  ok('a new name keeps the entry time',(await at())===t0);
  await rpc('save_fatal',me,Y,'Renamed',J(T.slice(0,4)),T[1]);
  ok('new teams move the entry time',(await at())>t0);
  await rpc('save_fatal',other,Y,'Theirs',J(T.slice(2,8)),T[3]);
  g=await rpc('get_season_games',me,Y);
  const them=g.fatal.find(f=>!f.teams);
  ok('before the lock others only show that they are in',g.fatal.length===2&&!!them&&Object.keys(them).join()==='player');
  ok('every save is logged',(await q('select count(*)::int as n from public.fatal_log'))[0].n===4);
  // draft
  ok('only the host starts the draft',/Host only/.test(await fails('host_start_draft',other,Y)||''));
  ok('no picks before the draft',/not started/.test(await fails('draft_pick',me,Y,0,T[0])||''));
  await rpc('host_start_draft',me,Y);
  ok('a draft starts once',/already started/.test(await fails('host_start_draft',me,Y)||''));
  g=await rpc('get_season_games',me,Y);
  const ord=g.draft.order,k=ord.length;
  ok('everyone is in the order once',new Set(ord).size===k&&k===g.players.length);
  // sign each player in directly, whatever their code is by now
  const tok={};
  for(const n of ord)tok[n]=(await q("insert into public.sessions(player_id) select id from public.players where name=$1 returning token",[n]))[0].token;
  ok('out of turn is refused',/not your turn/.test(await fails('draft_pick',tok[ord[1]],Y,0,T[0])||''));
  ok('an unknown team is refused',/Not an FBS/.test(await fails('draft_pick',tok[ord[0]],Y,0,'Nope')||''));
  const seq=[...ord,...ord.slice().reverse(),...ord];
  for(let i=0;i<seq.length;i++)await rpc('draft_pick',tok[seq[i]],Y,i,T[i]);
  g=await rpc('get_season_games',me,Y);
  ok('picks snake back and forth',g.draft.picks.map(p=>p.player).join()===seq.join());
  const nx=ord[k-1];
  ok('a taken team is refused',/taken/.test(await fails('draft_pick',tok[nx],Y,seq.length,T[0])||''));
  ok('a double tap at the turn does not use the second pick',/already in/.test(await fails('draft_pick',tok[nx],Y,seq.length-1,T[21])||''));
  await rpc('draft_pick',tok[nx],Y,seq.length,T[20]);
  ok('undo is for the host and the pick they saw',/Host only/.test(await fails('host_undo_draft',other,Y,seq.length+1)||'')&&/moved on/.test(await fails('host_undo_draft',me,Y,3)||''));
  await rpc('host_undo_draft',me,Y,seq.length+1);
  ok('undo takes back one pick',(await rpc('get_season_games',me,Y)).draft.picks.length===seq.length);
  // the lock
  await q("update public.mg_seasons set lock_at=now()-interval '1 minute' where season=2027");
  ok('no bubble changes after the lock',/locked/.test(await fails('save_fatal',me,Y,'x',J(T.slice(0,4)),T[0])||''));
  g=await rpc('get_season_games',me,Y);
  ok('bubbles show after the lock',g.locked&&g.fatal.every(f=>f.teams.length>=4));
  for(let i=seq.length;i<k*8;i++){const r=Math.floor(i/k),j=i%k;await rpc('draft_pick',tok[ord[r%2?k-1-j:j]],Y,i,T[i])}
  ok('a running draft can finish after the lock, with 8 teams each',/over/.test(await fails('draft_pick',tok[ord[0]],Y,k*8,T[39])||''));
  for(let i=k*8;i>=0;i--)await rpc('host_undo_draft',me,Y,i);
  ok('undoing everything cancels the draft',(await rpc('get_season_games',me,Y)).draft===null);
  ok('a draft cannot start after the lock',/already started/.test(await fails('host_start_draft',me,Y)||''));
  await db.exec('set role anon');
  for(const t of ['mg_seasons','team_seasons','fatal_entries','fatal_log','drafts','draft_picks']){let e0=null;try{await q('select * from public.'+t)}catch(e){e0=e.message}ok('anon cannot read '+t,/permission denied/.test(e0||''))}
  ok('anon can call the season games functions',!!(await rpc('get_season_games',me,null)).season);
  await db.exec('reset role');
  const mig=fs.readFileSync(new URL('../migrations/014_fatal_four_draft.sql',import.meta.url),'utf8');
  await db.exec(mig);await db.exec(mig);
  ok('migration 014 can run again and keeps the entries',(await rpc('get_season_games',me,Y)).fatal.length===2);
  // and on a database that has never had these tables
  await db.exec('drop table public.draft_picks,public.drafts,public.fatal_log,public.fatal_entries,public.team_seasons,public.mg_seasons cascade; drop function public.get_season_games(uuid,int),public.save_fatal(uuid,int,text,jsonb,text),public.host_start_draft(uuid,int),public.draft_pick(uuid,int,int,text),public.host_undo_draft(uuid,int,int)');
  await db.exec(mig);
  g=await rpc('get_season_games',me,null);
  ok('migration 014 sets everything up from scratch',g.season===Y&&g.lock_at.startsWith('2027-09-02T16:00'),g.lock_at);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);

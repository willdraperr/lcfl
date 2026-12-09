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
const mk=async(i,hours,fav,line,extra='')=>(await q(`insert into public.games(external_id,away,home,kickoff,fav_side,line${extra?',status,away_score,home_score':''}) values ($1,$2,$3,now()+($4||' hours')::interval,$5,$6${extra}) returning id`,['e'+i,'Away'+i,'Home'+i,String(hours),fav,line]))[0].id;
const gOpen=await mk(1,48,'home',7.5);
const gOpen2=await mk(2,50,'away',3.5);
const gLive=await mk(3,-1,'home',3.5);
const gFinal=await mk(4,-30,'home',7.0,",'final',17,24");   // home wins by 7 = push on 7.0
const gFinal2=await mk(5,-30,'away',6.5,",'final',31,20");  // away favored, wins by 11 covers
await rpc('host_set_week_games',host.token,wk.id,[gOpen,gOpen2,gLive,gFinal,gFinal2]);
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

// 12 game cap and line freeze
const extra=[];for(let i=0;i<8;i++)extra.push(await mk(100+i,100+i,'home',3.5));
const err13=await fails('host_set_week_games',host.token,wk.id,[gOpen,gOpen2,gLive,gFinal,gFinal2,...extra,await mk(200,300,'home',2.5)]);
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
const np=await rpc('host_add_player',host.token,'New Friend');
ok('add player returns code that logs in',!!(await rpc('login',np.code)).token);
const old=codes['R. Gavenda'];const gid=(await q("select id from public.players where name='R. Gavenda'"))[0].id;
const rc=await rpc('host_reset_code',host.token,gid);
ok('reset replaces old code',(await rpc('login',old)).error==='Code not recognized'&&!!(await rpc('login',rc.code)).token);
const secondHost=await fails('host_list_players',sri.token);ok('only host lists players',/Host only/.test(secondHost||''));
let dupHost=null;try{await q("update public.players set is_host=true where name='S. Srivastava'")}catch(e){dupHost=e.message}
ok('only one host allowed',/duplicate key/.test(dupHost||''),dupHost);
await rpc('host_set_champion',host.token,2025,(await q("select id from public.players where name='S. Srivastava'"))[0].id);
ok('champions readable',(await rpc('get_champions',sri.token))[0].name==='S. Srivastava');
await rpc('logout',sri.token);
ok('logout kills token',/Not signed in/.test(await fails('get_week',sri.token)||''));
// brute force limit
for(let i=0;i<31;i++)await rpc('login','AAA-BBBBBB');
ok('rate limit after repeated failures',/Too many/.test((await rpc('login',codes['W. Draper'])).error||''));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);

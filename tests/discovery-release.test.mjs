import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
createRequire(resolve('package.json'))('fake-indexeddb/auto');

const ext='a'.repeat(32), page='https://example.com/story', local='https://library.example/article';
const marker='SAMPLE-SELECTION', key='overlay_discovery_blocklist', relay='wss://offline.invalid';
const way='https://web.archive.org/web/20250101/', today='https://archive.ph/newest/';
const short='https://archive.ph/AbC12', long='https://archive.ph/2021.03.29-224620/';
const path12='https://12ft.io/', q12=u=>path12+'proxy?q='+encodeURIComponent(u);
const google=u=>'https://webcache.googleusercontent.com/search?q=cache:'+encodeURIComponent(u);
const plain=encodeURIComponent('#:~:text='+marker);
const combined=encodeURIComponent('#section:~:text='+marker);
const multi=encodeURIComponent('#:~:foo=1&text='+marker);
const mixed='%23section%3a%7E:%74ext%3D'+marker;
let mem={}, calls=[], failedOp='';
function storageError(cb){
    globalThis.chrome.runtime.lastError={message:'simulated storage error'};
    try {cb?.();} finally {delete globalThis.chrome.runtime.lastError;}
}
globalThis.chrome={runtime:{id:ext,getURL:path=>'chrome-extension://'+ext+'/'+path},storage:{local:{
    get(keys,cb){
        const list=Array.isArray(keys)?keys:[keys];
        if(failedOp==='mute' && list.includes('overlay_site_off'))return storageError(cb);
        if(failedOp==='get' && list.includes('url_discovery_aliases'))return storageError(cb);
        cb(keys==null?{...mem}:Object.fromEntries(list.filter(k=>k in mem).map(k=>[k,mem[k]])));
    },
    set(entries,cb){
        if(failedOp==='set' && 'url_discovery_aliases' in entries)return storageError(cb);
        Object.assign(mem,entries);cb?.();
    },
    remove(keys,cb){
        if(failedOp==='reset' && [].concat(keys).includes('url_discovery_aliases'))return storageError(cb);
        for(const k of [].concat(keys))delete mem[k];
        cb?.();
    }
}}};
const load=name=>import(pathToFileURL(resolve('src/'+name+'.js')));
const {NostrClient}=await load('shared/nostr-client');
const {enrichArticleForPlatform}=await load('shared/platforms/index');
const {recordAlias,loadAliasMap,readerDiscoveryUrl}=await load('shared/url-aliases');
const {normalize}=await load('shared/metadata/url-normalizer');
const {handleOverlayMessage:send,_resetOverlayCachesForTests:reset}=await load('background/overlay');
NostrClient.connectToRelay=async()=>{throw Error('network disabled')};
NostrClient.queryRelays=async(urls,filter)=>{
    calls.push(filter);
    return {events:[],byRelay:{[relay]:{received:0,eose:true}}};
};

const {ContentExtractor}=await load('shared/content-extractor');
const {resetWorkspace}=await load('shared/identity-profiles');
const companion='url_discovery_aliases';
const escaped=page+'?z=9%23:~:foo=1&text='+marker;
const original=page+'?z=9&a=1';
const middle='https://index.example/other';

function start(blocklist){
    reset();calls=[];failedOp='';
    mem={'xray:flags':JSON.stringify({inlineOverlay:true,networkOverlay:true,liveUrlDiscovery:true}),
        preferences:JSON.stringify({relays:[{url:relay}]}),overlay_site_off:'[]'};
    if(blocklist!==undefined)mem[key]=JSON.stringify(blocklist);
}
async function capture({tab=short,canonical,og,hidden}={}){
    globalThis.window={location:{href:tab}};
    globalThis.document={
        title:'Test capture',body:{innerHTML:'<p>Sample</p>'},
        querySelector(s){
            if(s==='link[rel="canonical"]' && canonical)return {href:canonical};
            if(s==='meta[property="og:url"]' && og)return {content:og};
            if(s==='input#HIDDEN_URL' && hidden)return {value:hidden};
            return null;
        },
        querySelectorAll(){return [];}
    };
    try {
        // Real fallback extractor calls the same getCanonicalUrl() as Readability.
        const input=ContentExtractor.extractSimple(), picked=input.url;
        const article=await enrichArticleForPlatform({...input,comments:[{}],scholar:{},markdown:'Sample'},null);
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(article.capture_url,tab);
        assert.equal((await loadAliasMap())[normalize(tab)],article.url,'missing capture alias');
        return {article,picked};
    } finally {delete globalThis.window;delete globalThis.document;}
}
async function readerObservation(article){
    // Repeat the observation made by Reader when it opens a capture.
    assert.ok(await recordAlias(article.capture_url,article.url));
}
async function lookup(url){
    reset();calls=[];
    const sender={id:ext,tab:{id:1,url},url};
    const result=await send({type:'xray:overlay:lookup',url,ring:'everyone'},sender);
    assert.ok(result.ok,JSON.stringify(result));
    return Object.fromEntries(['#r','#i'].map(k=>[k,calls.flatMap(f=>f[k]||[])]));
}
function noSelection(tags){
    const hits=Object.fromEntries(Object.entries(tags).map(([k,urls])=>[k,urls.filter(u=>u.includes(marker))]));
    assert.deepEqual(hits,{'#r':[],'#i':[]},'selection in outbound filters '+JSON.stringify(hits));
}
function contains(tags,url){
    for(const [k,urls] of Object.entries(tags))assert.ok(urls.includes(url),k+' missing '+url+' in '+JSON.stringify(urls));
}
function clean(tags,url){noSelection(tags);contains(tags,url);}
async function save(a,b){assert.ok(await recordAlias(a,b));}

// Release invariants. Assert exact boundaries, plus positive controls to prevent
// a disabled implementation from passing a privacy test by doing nothing.
const {collectBackup,mergeBackup}=await load('shared/backup');
const {pullPageFromRelays:pull,buildGraphJoinFilters:join,buildArchiveReconstructFilters,buildClaimLookupFilters}=await load('shared/context/relay-pull');
const {resolveEventWebIdentity:identity}=await load('shared/context/anchor-resolve');
const excluded=async url=>{
    const seen=await lookup(url);
    assert.deepEqual(calls,[],JSON.stringify(seen));
};
function only(tags,...expected){
    const allowed=new Set(expected.flatMap(url=>[url,url.replace('https://','https://www.')]));
    for(const url of expected)contains(tags,url);
    for(const urls of Object.values(tags))for(const url of urls)assert.ok(allowed.has(url),url);
}
const selected=original+multi;
const picks=[{canonical:long+escaped},{og:long+escaped}];

test('G01 Consent, mute and policy suppress both hops without suppressing ordinary enabled lookup',async()=>{
    for(const flag of ['inlineOverlay','networkOverlay','liveUrlDiscovery']){
        start();
        mem['xray:flags']=JSON.stringify({...JSON.parse(mem['xray:flags']),[flag]:false});
        await excluded(page);
    }
    start();mem.overlay_site_off='["example.com"]';await excluded(page);await excluded('https://example.com./story');
    start();mem.overlay_site_off='["example.com."]';await excluded(page);
    start();mem.overlay_site_off='["example.com"]';failedOp='mute';await excluded(page);
    for(const mute of ['null','{}','[42]','{broken']){
        start();mem.overlay_site_off=mute;await excluded(page);
    }
    start();delete mem.overlay_site_off;only(await lookup(page),page);
    for(const list of [null,{},['*.'],['example.com..'],['。example.com'],['**.example.com'],['*.example.com']]){
        start(list);await save(page,middle);await excluded(page);
    }
    for(const list of [undefined,[],['unrelated.example']]){
        start(list);only(await lookup(page),page);
    }
});

test('G02 The actual extractor and both canonical pickers preserve privacy before and after Reader',async()=>{
    for(const opts of picks){
        start();const {article}=await capture(opts);
        for(const opened of [false,true]){
            if(opened)await readerObservation(article);
            clean(await lookup(short),short);
        }
    }
});
test('Reader archive and claim filters use the pre-sort mirror address without changing the article',async()=>{
    const builders=[buildArchiveReconstructFilters,buildClaimLookupFilters];
    for(const [opts,target] of [
        [{tab:way+page+'%23:~:text='+marker},page],
        [{tab:way+today+escaped},page+'?z=9'],
        [{tab:way+page+'?utm_source=abc%23:~:foo=1&%74ext='+marker},page],
        [{tab:way+selected},normalize(original)],
        [{canonical:long+escaped},page+'?z=9'],
        [{og:long+escaped},page+'?z=9']
    ]){
        start();
        const {article}=await capture(opts);
        const stored=article.url;
        assert.ok(stored.includes(marker));
        await readerObservation(article);
        const url=await readerDiscoveryUrl(article);
        assert.equal(article.url,stored);
        for(const build of builders){
            const filters=build(url);
            assert.equal(filters.length,2);
            clean({'#r':filters[0]['#r'],'#i':filters[1]['#i']},target);
        }
    }
    for(const literal of [page+plain,page+'/issue%2312',page+'?tag=%23node']){
        const url=await readerDiscoveryUrl({url:literal});
        for(const build of builders)assert.ok(build(url)[0]['#r'].includes(literal));
    }
});

test('Reader never sends an ambiguous sorted mirror query when provenance is absent or unrelated',async()=>{
    start();
    const {article}=await capture({canonical:long+escaped});
    for(const build of [buildArchiveReconstructFilters,buildClaimLookupFilters])assert.deepEqual(build(article.url),[]);
    const hint=JSON.parse(mem[companion])[normalize(short)];
    for(const invalid of [null,{...hint,for:middle},{...hint,url:middle},{...hint,via:'https://other.example'},
        {...hint,url:page+'?text='+marker+'&z=9'}]){
        mem[companion]=JSON.stringify({[normalize(short)]:invalid});
        assert.equal(await readerDiscoveryUrl(article),'');
    }
    failedOp='get';
    assert.equal(await readerDiscoveryUrl(article),'');
    assert.equal(await readerDiscoveryUrl({...article,capture_url:way+today+escaped}),page+'?z=9');
    assert.equal(await readerDiscoveryUrl({...article,capture_url:way+middle+plain}),'');
});

test('Reader suppresses a pre-sorted directive tail while retaining ordinary text search URLs',async()=>{
    start();
    const sorted=way+normalize(escaped);
    const {article}=await capture({tab:sorted});
    assert.equal(await readerDiscoveryUrl(article),'');
    for(const build of [buildArchiveReconstructFilters,buildClaimLookupFilters])assert.deepEqual(build(sorted),[]);
    const search=page+'?text=topic';
    const cleanCapture=await capture({tab:way+search});
    assert.equal(await readerDiscoveryUrl(cleanCapture.article),search);
    assert.equal(await readerDiscoveryUrl({url:search}),search);
});

test('G03 DOM recovery and alias flattening are private in either write order',async()=>{
    for(const hidden of [page+combined,escaped,selected]){
        for(const first of [false,true]){
            start();
            if(first)await save(local,short);
            await capture({hidden});
            if(!first)await save(local,short);
            assert.equal((await loadAliasMap())[local],normalize(hidden));
            clean(await lookup(local),local);
            clean(await lookup(short),short);
        }
    }
});
test('G04 Failed reads, missing hints and old storage must not turn a derived URL into a literal',async()=>{
    for(const loss of ['get','absent','truncated','wrongType','wrongTerminal']){
        start();await capture({canonical:long+selected});await save(local,short);
        if(loss==='get')failedOp='get';
        if(loss==='absent')delete mem[companion];
        if(loss==='truncated')mem[companion]='{"url":';
        if(loss==='wrongType')mem[companion]='[]';
        if(loss==='wrongTerminal')mem[companion]=JSON.stringify({[local]:{for:page,url:middle}});
        clean(await lookup(local),local);
    }
});
test('G05 Failed persistence cannot expose the raw terminal, including after retry',async()=>{
    start();await save(local,short);failedOp='set';
    try{await recordAlias(short,normalize(selected),long+selected);}catch{/* refusal is safe */}
    failedOp='';
    clean(await lookup(local),local);
    await capture({canonical:long+selected});
    clean(await lookup(local),local);
});
test('G06 A backup merge cannot enable a query the exporting profile would suppress',async()=>{
    start();await capture({canonical:long+selected});await save(local,short);
    clean(await lookup(local),local);
    const backup=await collectBackup({includeSourceBytes:false});
    start();
    for(let i=0;i<2;i++){
        assert.deepEqual((await mergeBackup(backup)).errors,[]);
        assert.equal((await loadAliasMap())[local],normalize(selected));
        clean(await lookup(local),local);
    }
});
test('G07 Successful archive reset leaves no captured alias, selection or stale lookup',async()=>{
    start();await save(local,way+selected);
    const savedPrefs=mem.preferences;
    assert.ok(JSON.stringify(mem).includes(marker));
    await resetWorkspace({idb:{deleteDatabase(){}}});
    assert.equal(mem.preferences,savedPrefs);
    for(const needle of [marker,local,page])assert.ok(!JSON.stringify(mem).includes(needle),needle);
    only(await lookup(local),local);
    await save(local,way+selected);
    failedOp='reset';
    await assert.rejects(resetWorkspace({idb:{deleteDatabase(){}}}));
    assert.equal(mem.preferences,savedPrefs);
    failedOp='';
    await resetWorkspace({idb:{deleteDatabase(){}}});
    assert.ok(!JSON.stringify(mem).includes(marker));
});
test('G08 A direct literal and an ordinary saved literal remain addressable',async()=>{
    for(const literal of [page+plain,page+'/issue%2312',page+'?tag=%23node']){
        start();contains(await lookup(literal),literal);await save(local,literal);
        contains(await lookup(local),literal);
    }
});
test('G09 Wrapper and destination rules cover raw, nested and persisted lookups',async()=>{
    for(const [wrapper,host] of [[u=>way+u,'web.archive.org'],[u=>today+u,'archive.ph'],
        [q12,'12ft.io'],[google,'webcache.googleusercontent.com'],[u=>q12(way+u),'web.archive.org']]){
        for(const [target,block] of [[selected,host],[selected,'example.com'],['https://docs.google.com/a'+plain,'other.example']]){
            const raw=wrapper(target);
            start([block]);await excluded(raw);await save(local,raw);only(await lookup(local),local);
        }
    }
});
test('G10 Parameter order, repeated keys and mixed encodings never carry selected text',async()=>{
    const wrappers=[u=>way+u,u=>today+u,u=>path12+u,q12,google,u=>q12(way+u),
        u=>'https://example-com.cdn.ampproject.org/c/s/'+u.slice(8)];
    for(const wrap of wrappers)for(const content of ['?z=9&a=1','?a=1&z=9','?tag=%23node&b=2&b=1']){
        for(const tail of [plain,combined,multi,mixed,'%23:~:foo=1&text='+marker,'%23:~:foo=1&%74ext='+marker]){
            start();const raw=wrap(page+content+tail);
            const tags=await lookup(raw);
            noSelection(tags);
            contains(tags,normalize(page+content));
            await save(local,raw);clean(await lookup(local),local);
        }
    }
});
test('G11 A malformed sibling cannot hide an encoded text field',async()=>{
    for(const separator of ['&other=%','&other=%E0%A4']){
        const raw=way+page+'?a=1%23:~:foo=1'+separator+'&%74ext='+marker;
        start();noSelection(await lookup(raw));await save(local,raw);clean(await lookup(local),local);
    }
});
test('G12 Ambiguous legacy records stay private when Reader observes the same pair again',async()=>{
    for(const raw of [normalize(escaped),normalize(selected),normalize(way+escaped)]){
        start();
        mem.url_aliases=JSON.stringify({[local]:raw,[short]:raw});
        clean(await lookup(local),local);
        await readerObservation({url:raw,capture_url:local});
        clean(await lookup(local),local);
    }
});
test('G13 Clean captures and ordinary aliases return the intended story in both filters',async()=>{
    for(const args of [{hidden:page},{canonical:long+page},{og:long+page}]){
        start();const {article}=await capture(args);await readerObservation(article);
        only(await lookup(short),short,page);
    }
    start();await save(local,page);only(await lookup(local),local,page);
});
test('G14 A real blocklist or explicit suppression wins over stored discovery hints',async()=>{
    for(const url of ['','http://example.com/story','https://docs.google.com/x','https://localhost/a',page+combined]){
        start();await save(local,way+selected);
        const raw=(await loadAliasMap())[local];
        mem[companion]=JSON.stringify({[local]:{for:raw,url}});
        only(await lookup(local),local);
    }
});
test('G15 A page cannot authorize another tab or issue an explicit card pull',async()=>{
    for(const [type,url] of [['lookup',middle],['pull',page]]){
        start();
        const res=await send({type:'xray:overlay:'+type,url,ring:'everyone'},{id:ext,url:page,tab:{id:1,url:page}});
        if(type==='pull')assert.equal(res.ok,false); // A stale tab may still have a local summary.
        assert.deepEqual(calls,[]);
    }
});
test('G16 Off-page primary and superseded atoms never seed the hash query',()=>{
    for(const kind of [30040,30072,30073]){
        const hash='b'.repeat(64), tags=[['d','item'],['r',page],['i',page],['x',hash]];
        const atom={kind,id:'1'.repeat(64),pubkey:'c'.repeat(64),created_at:11,tags};
        const replacement={...atom,id:'2'.repeat(64),created_at:12,tags:[['r',middle],...tags]};
        const hashes=events=>join(events,{urlCandidates:[page]}).flatMap(f=>f['#x']||[]);
        assert.deepEqual(hashes([atom]),[hash]);
        assert.equal(identity(replacement).primaryUrl,middle);
        for(const pair of [[atom,replacement],[replacement,atom]])assert.deepEqual(hashes(pair),[]);
    }
});
test('G17 Empty candidates make zero requests and failed filters never count as replies',async()=>{
    const opts={url:page,ring:'everyone',configuredRelays:[relay]};
    const trace=[];
    const reject=async f=>{trace.push(f);throw Error('offline');};
    await pull({...opts,urlCandidates:[],knownHashes:['a'.repeat(64)],queryRelays:reject});
    assert.equal(trace.length,0);
    const fail=await pull({...opts,queryRelays:reject});
    assert.deepEqual([fail.relaysAnswered,fail.relaysFailed,fail.filterFailures],[0,1,2]);
    const partial=await pull({...opts,queryRelays:async f=>f['#r']?reject(f):{events:[],relaysAnswered:1,relaysFailed:0}});
    assert.deepEqual([partial.relaysAnswered,partial.relaysFailed,partial.filterFailures],[1,0,1]);
});
test('G18 Reordered observations with the same normalized key update safely in either order',async()=>{
    const content=way+page+'?text='+marker+'&z=9%23:~:foo=1', selection=way+escaped;
    assert.equal(normalize(content),normalize(selection));
    start();
    for(const raw of [selection,content,selection,content,selection]){
        await save(local,raw);
        const tags=await lookup(local);
        if(raw===content)contains(tags,page+'?text='+marker+'&z=9');
        else clean(tags,local);
    }
});

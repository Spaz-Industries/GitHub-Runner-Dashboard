import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from '../src/server.js';
test('serves UI and API, coalesces status refresh, rejects other methods and routes', async()=>{
  let calls=0;
  const server=createServer(async()=>{calls++;return {runners:[],hostname:'test'}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port;
  try{
    const ui=await fetch(url);
    assert.equal(ui.status,200);
    assert.match(await ui.text(),/Runner Dashboard/);
    assert.match(ui.headers.get('content-security-policy'),/frame-ancestors 'none'/);
    const results=await Promise.all([fetch(url+'/api/status'),fetch(url+'/api/status')]);
    assert.deepEqual(await results[0].json(),{runners:[],hostname:'test'});
    assert.equal(calls,1);
    assert.equal((await fetch(url+'/api/status',{method:'POST'})).status,405);
    assert.equal((await fetch(url+'/missing')).status,404);
  }finally{server.close();await once(server,'close');}
});
test('returns a generic 503 when status collection fails',async()=>{
  const server=createServer(async()=>{throw Error('secret internal path')});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/status');
    assert.equal(r.status,503);
    assert.doesNotMatch(await r.text(),/secret/);
  }finally{server.close();await once(server,'close');}
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createApp} from '../src/app.js';
test('all Studio entry points serve the redesigned standalone page',async()=>{
 const server=createServer(await createApp());server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const base='http://127.0.0.1:'+server.address().port;
  for(const path of ['/admin','/admin/','/admin.html']){
   const response=await fetch(base+path);assert.equal(response.status,200);assert(response.headers.get('content-type').includes('text/html'));assert.equal(response.headers.get('cache-control'),'no-cache');
   const html=await response.text();assert(html.includes('Your publishing desk'));assert(html.includes('boh-studio-appearance'));assert(!html.includes('Fictional data'));assert(!html.includes('admin@example.test'));
  }
  const missing=await fetch(base+'/src/studio.js');assert.equal(missing.status,404);assert(missing.headers.get('content-type').includes('application/json'));
 }finally{await new Promise((resolve)=>server.close(resolve));}
});

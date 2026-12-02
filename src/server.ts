import { installation } from './settings.js';
import { application } from './http.js';
import { integer } from './input.js';
import { rule } from './model.js';
import { Store } from './store.js';

function config() {
  const raw = process.env.PORT ?? '8080';
  rule(/^\d{1,5}$/.test(raw),'invalid-port','PORT 须为端口号',400);
  const port = integer(Number(raw),'PORT',0,65535);
  return { port, ...installation() };
}

function launch() {
  const options = config();
  const store = new Store(options.file,options.policy);
  const server = application(store);
  let closed=false;
  function release() {
    if (!closed) {
      closed=true;
      store.close();
    }
  }
  function stop() { server.close(release); }
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
  server.once('error',error=>{
    console.error(error.message);
    release();
    process.exitCode=1;
  });
  server.listen(options.port,'127.0.0.1',()=>{
    const address=server.address();
    if (address && typeof address !== 'string') console.log('征文评审与入藏工作台 http://127.0.0.1:'+address.port);
  });
}

try { launch(); }
catch (error) {
  console.error(error instanceof Error?error.message:String(error));
  process.exitCode=1;
}

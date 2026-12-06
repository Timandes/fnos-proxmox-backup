/** Browser regression against the gateway and assets extracted from the built FPK. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {X509Certificate} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer as http} from 'node:http';
import {createServer as https} from 'node:https';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [stagedServer, cliPath] = process.argv.slice(2);
assert(stagedServer && cliPath, 'Pass the extracted app/server directory and PBS CLI 4.0.11 path.');
const standardPorts = process.env.PB_TEST_STANDARD_PORTS === '1';
const {chromium} = createRequire(import.meta.url)(process.env.PB_PLAYWRIGHT_MODULE || 'playwright');
const {createGatewayApp} = await import(pathToFileURL(resolve(stagedServer, 'proxmox-backup-gateway.mjs')));
const scratch = await mkdtemp(join(tmpdir(), 'proxmox-backup-browser-'));
const servers = [];
let browser;
try {
  const keyPath = join(scratch, 'key.pem');
  const certPath = join(scratch, 'cert.pem');
  execFileSync('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-x509', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', keyPath, '-out', certPath], {stdio:'ignore'});
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  const listen = async (server, port = 0) => {
    servers.push(server);
    await new Promise((resolve, reject) => server.on('error', reject).listen(port, '127.0.0.1', resolve));
    return server.address().port;
  };
  const requests = [];
  const secret = '92c4943d-e513-4e97-a933-1f92e6bd10f5'; // Test fixture only.
  const fakePBS = await listen(https({cert,key}, (req, res) => {
    requests.push({path:req.url, accepted:req.headers.authorization === 'PBSAPIToken tester@pbs!gui:' + secret});
    const u = new URL(req.url, 'https://localhost');
    const allowed = requests.at(-1).accepted && u.pathname === '/api2/json/admin/datastore/example/groups' &&
      u.searchParams.get('ns') === 'team/test';
    res.writeHead(allowed ? 200 : 403, {'Content-Type':'application/json'}).end(JSON.stringify({data:[]}));
  }));
  const app = createGatewayApp({cliPath});
  const base = '/app/proxmox-backup/';
  const httpPort = await listen(http(handler), standardPorts ? 5666 : 0);
  const httpsPort = await listen(https({cert,key}, handler), standardPorts ? 5667 : 0);
  function handler(req,res) {
    if (req.url === '/test-desktop' || req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      return res.end('<iframe title="Proxmox Backup" src="' + base + '"></iframe>');
    }
    // Only in this isolated fixture: model the trusted headers added by the fnOS gateway.
    req.headersDistinct['x-trim-userid'] = ['1001'];
    req.headersDistinct['x-trim-isadmin'] = ['true'];
    app(req,res);
  }
  browser = await chromium.launch({executablePath:process.env.PB_CHROMIUM || undefined});
  const ctx = await browser.newContext({ignoreHTTPSErrors:true});
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:' + httpPort + base);
  await page.getByText('当前通过 HTTP 打开，不能输入 Token 密钥。', {exact:true}).waitFor({timeout:3500});
  assert.equal(await page.locator('input[type=password]').count(), 0);
  assert.equal(await page.getByRole('button',{name:'测试连接', exact:true}).count(), 0);
  assert.equal(requests.length, 0);

  const httpsUrl = 'https://127.0.0.1:' + httpsPort;
  let desktop = page;
  if (standardPorts) {
    const link = page.getByRole('link', {name:'打开飞牛 HTTPS 桌面'});
    assert.equal(await link.getAttribute('href'), httpsUrl + '/');
    [desktop] = await Promise.all([page.waitForEvent('popup'), link.click()]);
  } else {
    assert.equal(await page.getByRole('link', {name:'打开飞牛 HTTPS 桌面'}).count(), 0);
    await page.goto(httpsUrl + '/test-desktop');
  }
  const frame = desktop.frameLocator('iframe');
  await frame.getByText('版本与首版目标一致：4.0.11').waitFor();
  assert.equal(await frame.getByRole('link',{name:'在浏览器新标签页打开'}).getAttribute('href'), base);
  await frame.getByLabel('服务器地址').fill('127.0.0.1');
  await frame.getByLabel('端口',{exact:true}).fill(String(fakePBS));
  await frame.getByLabel('Datastore').fill('example');
  await frame.getByLabel('命名空间').fill('team/test');
  await frame.getByLabel('API Token ID').fill('tester@pbs!gui');
  await frame.getByLabel('TLS SHA-256 指纹（可选）').fill(new X509Certificate(cert).fingerprint256);
  const input = frame.getByLabel('Token 密钥',{exact:true});
  await input.click();
  await input.pressSequentially(secret);
  assert.equal(await input.inputValue(), secret);
  await frame.getByRole('button',{name:'测试连接',exact:true}).click();
  await frame.getByText(/^连接成功：/).waitFor();
  assert.equal(await input.inputValue(), '');
  assert(!desktop.url().includes(secret));
  assert.deepEqual(await frame.locator('body').evaluate(() => [localStorage.length, sessionStorage.length]), [0,0]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].accepted, true);
  await input.fill('incorrect-fixture-token');
  await frame.getByRole('button',{name:'测试连接',exact:true}).click();
  await frame.getByText(/^无法读取备份组。/).waitFor();
  assert.equal(await input.inputValue(), '');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].accepted, false);
  const [standalone] = await Promise.all([
    desktop.waitForEvent('popup'), frame.getByRole('link',{name:'在浏览器新标签页打开'}).click(),
  ]);
  await standalone.getByLabel('Token 密钥',{exact:true}).waitFor();
  assert(await standalone.getByLabel('Token 密钥',{exact:true}).isEditable());
  console.log('Browser OK: HTTP form blocked; HTTPS embedded and standalone inputs editable; real CLI accepted fixture token and rejected incorrect token.');
} finally {
  await browser?.close();
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  await rm(scratch, {recursive:true, force:true});
}

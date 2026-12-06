// 只负责把片头 + 许可 + 引导三道闸门过掉，供其它测试脚本 require
const sleep = ms => new Promise(r => setTimeout(r, ms));
module.exports = async function gate(p) {
  await p.evaluate(() => { const b = document.getElementById('introSkip'); if (b) b.click(); });
  await sleep(700);
  await p.evaluate(() => {
    const box = document.getElementById('discBody');
    if (box) { box.scrollTop = box.scrollHeight; box.dispatchEvent(new Event('scroll')); }
  });
  await sleep(400);
  await p.evaluate(() => { const b = document.getElementById('discOk'); if (b && !b.disabled) b.click(); });
  await sleep(700);
  await p.evaluate(() => { const b = document.getElementById('gdClose'); if (b) b.click(); });
  await sleep(400);
  return p.evaluate(() => ({
    disc: !!document.getElementById('disc'),
    gd: (document.getElementById('guide') || {}).hidden,
    blocked: document.documentElement.classList.contains('locked')
  }));
};

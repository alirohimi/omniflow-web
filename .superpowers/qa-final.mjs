import { chromium } from 'playwright';

const APP='http://localhost:5173';
const OUT='/Users/ichsanalirachimi/Documents/AI SAAS/omniflow-web/.superpowers/2026-12-12-container-card-spacing/shots';
const email=`qa_${Date.now()}@omniflow.local`;

async function measureGap(page, containerSel, childSel) {
  return page.evaluate(([cs, chs]) => {
    const c = document.querySelector(cs);
    if (!c) return { found:false, gaps:[] };
    const kids = Array.from(c.querySelectorAll(':scope > ' + chs));
    const gaps = [];
    for (let i=1;i<kids.length;i++){
      const a=kids[i-1].getBoundingClientRect(), b=kids[i].getBoundingClientRect();
      gaps.push(Math.round(b.top-a.bottom));
    }
    return { found:true, count:kids.length, gaps };
  }, [containerSel, childSel]);
}

const run = async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport:{width:1280,height:900} });
  const page = await ctx.newPage();
  const log=(...a)=>console.log('[qa]',...a);

  await page.goto(APP,{waitUntil:'networkidle'});
  if (await page.locator('input[type="email"]').count()) {
    const t=page.getByRole('button',{name:/create an account/i});
    if (await t.count()) await t.first().click().catch(()=>{});
    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').fill('qa-pass-12345');
    await page.getByRole('button',{name:/create account/i}).first().click();
    log('sign-up submitted');
  }
  await page.waitForSelector('nav.topnav',{timeout:25000});
  log('main shell');
  await page.waitForTimeout(600);
  const navTab=(l)=>page.getByRole('button',{name:new RegExp('^'+l)}).click();

  // DASHBOARD (no data)
  await navTab('Home'); await page.waitForTimeout(400);
  const dash = await page.evaluate(`
    Array.from(document.querySelectorAll('div[style*="flex-direction: column"][style*="gap: 20px"]'))
      .map(el => {
        const cards = Array.from(el.querySelectorAll(':scope > .card'));
        const gaps=[];
        for(let i=1;i<cards.length;i++){const a=cards[i-1].getBoundingClientRect();const b=cards[i].getBoundingClientRect();gaps.push(Math.round(b.top-a.bottom));}
        return {count:cards.length, gaps};
      }).filter(x=>x.count>=2)
  `);
  log('dashboard col gaps (no data):',JSON.stringify(dash));
  await page.screenshot({path:`${OUT}/1-dashboard.png`,fullPage:true});

  // SETTINGS
  await navTab('Settings'); await page.waitForTimeout(400);
  const set = await page.evaluate(`
    Array.from(document.querySelectorAll('div[style*="flex-direction: column"][style*="gap: 20px"]'))
      .map(el => {
        const cards = Array.from(el.querySelectorAll(':scope > .card'));
        const gaps=[];
        for(let i=1;i<cards.length;i++){const a=cards[i-1].getBoundingClientRect();const b=cards[i].getBoundingClientRect();gaps.push(Math.round(b.top-a.bottom));}
        return {count:cards.length, gaps};
      }).filter(x=>x.count>=1)
  `);
  log('settings col gaps:',JSON.stringify(set));
  await page.screenshot({path:`${OUT}/2-settings.png`,fullPage:true});

  // PORTFOLIO
  await navTab('Portfolio'); await page.waitForTimeout(400);

  // Tools tab: title-margin vs container-gap audit
  await page.getByRole('button',{name:/Reserve, Goals/i}).click();
  await page.waitForTimeout(400);
  const toolAudit = await page.evaluate(`(() => {
    const out = [];
    document.querySelectorAll('.grid-2').forEach(g => {
      g.querySelectorAll(':scope > div').forEach(col => {
        Array.from(col.children).forEach(ch => {
          const st = ch.classList.contains('section-title');
          const cs = getComputedStyle(ch);
          out.push({
            text: ch.textContent.trim().slice(0,30),
            isTitle: st,
            marginTop: cs.marginTop,
            mb: cs.marginBottom
          });
        });
      });
    });
    return out;
  })();
  `);
  // wrap: template literal with return at top-level is illegal — replace whole block with a function eval
  log('tools-tab children audit:',JSON.stringify(toolAudit));
  await page.screenshot({path:`${OUT}/3-tools-tab.png`,fullPage:true});

  // Add tab: disclosure gaps
  await page.getByRole('button',{name:'+ Add Account / Holding',exact:true}).click();
  await page.waitForTimeout(400);
  const add = await measureGap(page, '.grid-2', '.disclosure');
  log('add-tab disclosure gaps:',JSON.stringify(add));
  await page.screenshot({path:`${OUT}/4-add-tab.png`,fullPage:true});

  // FIRE (no data -> empty state .card)
  await page.getByRole('button',{name:/FIRE & Projection/i}).click();
  await page.waitForTimeout(400);
  const fireEmpty = await page.evaluate(`(() => {
    const el = document.querySelector('.fire-panel');
    if (!el) return {found:false};
    const kids = Array.from(el.children);
    const cs = getComputedStyle(el);
    return {
      found:true,
      containerGap: cs.gap,
      containerClass: el.className,
      kids: kids.map(k=>({cls:k.className.slice(0,30), margin: getComputedStyle(k).margin, text:k.textContent.trim().slice(0,40)}))
    };
  })();
  `);
  log('fire-panel (empty):',JSON.stringify(fireEmpty));
  await page.screenshot({path:`${OUT}/5-fire-panel.png`,fullPage:true});

  // Mobile settings (robust click, wrapped eval, FIRE panel check too)
  await page.setViewportSize({width:375,height:812});
  await page.waitForTimeout(300);
  await page.evaluate(`(() => {
    const btn = Array.from(document.querySelectorAll('nav.topnav button')).find(b => b.textContent.includes('Settings'));
    if (btn) btn.click();
  })();`);
  await page.waitForTimeout(500);
  await page.screenshot({path:`${OUT}/6-mobile-settings.png`,fullPage:true});
  const mobile = await page.evaluate(`(() => {
    const cards = Array.from(document.querySelectorAll('.card'));
    const gaps=[];
    for(let i=1;i<cards.length;i++){const a=cards[i-1].getBoundingClientRect();const b=cards[i].getBoundingClientRect();gaps.push(Math.round(b.top-a.bottom));}
    return {count:cards.length, gaps: gaps.slice(0,12)};
  })();`);
  log('mobile settings card gaps:',JSON.stringify(mobile));

  // Also check mobile dashboard (flex cols gap on mobile)
  await page.evaluate(`(() => {
    const btn = Array.from(document.querySelectorAll('nav.topnav button')).find(b => b.textContent.includes('Home'));
    if (btn) btn.click();
  })();`);
  await page.waitForTimeout(400);
  const mobileDash = await page.evaluate(`(() => {
    const cols = Array.from(document.querySelectorAll('div[style*="flex-direction: column"][style*="gap: 20px"]'));
    return cols.map(c => {
      const cards = Array.from(c.querySelectorAll(':scope > .card'));
      const gaps=[];
      for(let i=1;i<cards.length;i++){const a=cards[i-1].getBoundingClientRect();const b=cards[i].getBoundingClientRect();gaps.push(Math.round(b.top-a.bottom));}
      return {count:cards.length, gaps};
    }).filter(x=>x.count>=2);
  })();`);
  log('mobile dashboard col card gaps:',JSON.stringify(mobileDash));

  log('DONE');
  await browser.close();
};
run().catch(e=>{console.error('QA FAILED:',e.message?.slice(0,200));process.exit(1);});

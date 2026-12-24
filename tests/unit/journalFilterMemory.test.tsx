// @vitest-environment jsdom
import { act } from 'react';
import { createRoot,type Root } from 'react-dom/client';
import { MemoryRouter,Route,Routes,useLocation } from 'react-router-dom';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';

declare global{var IS_REACT_ACT_ENVIRONMENT:boolean}
globalThis.IS_REACT_ACT_ENVIRONMENT=true;

const KEY='winelog-journal-filters:signed-out';
let root:Root|null=null,host:HTMLDivElement|null=null,requested:string[]=[];

function Probe(){
  const location=useLocation();
  return <b data-testid="search">{location.search}</b>;
}

async function openJournal(at:string,total=0){
  requested=[];
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
    requested.push(String(url));
    return new Response(JSON.stringify({items:[],nextOffset:null,total}),{status:200,headers:{'content-type':'application/json'}});
  }));
  vi.resetModules();
  const {LibraryPage}=await import('../../src/features/wines/LibraryPage');
  host=document.createElement('div');
  document.body.appendChild(host);
  root=createRoot(host);
  await act(async()=>{root!.render(<MemoryRouter initialEntries={[at]}>
    <Probe/>
    <Routes><Route path="/journal" element={<LibraryPage/>}/></Routes>
  </MemoryRouter>)});
  return host;
}

const search=()=>host?.querySelector('[data-testid="search"]')?.textContent??'';
const journalCalls=()=>requested.filter(url=>url.startsWith('/api/journal'));

// Advance the whole debounce window even when the predicate is already true.
// This also catches a late search commit restoring a cleared filter.
const settled=async(until:()=>boolean)=>{
  for(let elapsed=0;elapsed<1000;elapsed+=100){
    await act(async()=>{await vi.advanceTimersByTimeAsync(100)});
  }
  expect(until()).toBe(true);
};

beforeEach(()=>{window.sessionStorage.clear();vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})});
afterEach(()=>{
  act(()=>root?.unmount());
  host?.remove();
  root=null;host=null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Journal filter memory',()=>{
  it('remembers the filters you left with',async()=>{
    await openJournal('/journal?country=France&style=red');
    expect(window.sessionStorage.getItem(KEY)).toBe('country=France&style=red');
  });

  it('restores them when you come back to a bare journal link',async()=>{
    window.sessionStorage.setItem(KEY,'country=France&style=red&offset=36');
    await openJournal('/journal',72);
    expect(search()).toBe('?country=France&style=red&offset=36');
  });

  it('does not fetch the unfiltered list on the way through',async()=>{
    // The restore happens before any request, so returning to the journal costs
    // one query for the list you wanted, not one for the reset list as well.
    window.sessionStorage.setItem(KEY,'country=France');
    await openJournal('/journal');
    expect(journalCalls()).toHaveLength(1);
    expect(journalCalls()[0]).toContain('country=France');
  });

  it('still holds the restored page once the search debounce has settled',async()=>{
    // The search input receives the restored query directly from the URL, so it
    // must not emit a second commit that clears the restored offset.
    window.sessionStorage.setItem(KEY,'query=Dujac&offset=36');
    await openJournal('/journal',72);
    await settled(()=>search().includes('offset=36'));
    expect(search()).toContain('offset=36');
    expect(search()).toContain('query=Dujac');
  });

  it('lets a link that carries its own filters win',async()=>{
    window.sessionStorage.setItem(KEY,'country=France');
    await openJournal('/journal?country=Italy');
    expect(search()).toBe('?country=Italy');
  });

  it('has nothing to restore once the filters are cleared',async()=>{
    window.sessionStorage.setItem(KEY,'');
    await openJournal('/journal');
    expect(search()).toBe('');
    expect(journalCalls()).toHaveLength(1);
  });
});

describe('Journal search responsiveness',()=>{
  it('keeps rapid typing local and commits one settled search',async()=>{
    await openJournal('/journal');
    const input=host!.querySelector('input[type=search]') as HTMLInputElement;
    const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value')!.set!;
    const before=journalCalls().length;

    await act(async()=>{
      for(const value of ['r','ro','ros','rosa','rosad','rosado']){
        setter.call(input,value);
        input.dispatchEvent(new Event('input',{bubbles:true}));
      }
    });

    // The controlled input has already caught up with the finger, while the
    // expensive URL/list state has not moved yet.
    expect(input.value).toBe('rosado');
    expect(search()).toBe('');
    expect(journalCalls()).toHaveLength(before);

    await settled(()=>search()==='?query=rosado');
    expect(search()).toBe('?query=rosado');
    expect(journalCalls()).toHaveLength(before+1);
    expect(journalCalls().at(-1)).toContain('query=rosado');
  });
});

describe('clearing the journal filters',()=>{
  const reset=()=>[...(host?.querySelectorAll('button')??[])].find(button=>button.textContent==='Reset filters');

  it('offers nothing to reset on a plain journal',async()=>{
    await openJournal('/journal');
    expect(reset()).toBeUndefined();
  });

  it('leaves the Favorites tab and a later page to their own controls',async()=>{
    // Neither is a filter, and a lone Reset took a line of the page for itself.
    await openJournal('/journal?favorite=1&offset=36',72);
    expect(reset()).toBeUndefined();
    expect(host!.querySelector('.journal-result-count')!.textContent).toBe('72 wines');
  });

  it('puts the journal back to its default in one press',async()=>{
    // Filters accumulate and are restored on the way back from a wine, so
    // without this the only way to a plain journal was editing the URL.
    await openJournal('/journal?query=roumier&style=red&country=France&sort=rating&offset=40');
    expect(reset()).toBeDefined();
    await act(async()=>{reset()!.click()});
    expect(search()).toBe('');
    expect(reset()).toBeUndefined();
  });

  it('forgets the filters it had remembered',async()=>{
    // Otherwise the next visit restores exactly what was just cleared.
    await openJournal('/journal?style=red&month=2026-08');
    expect(window.sessionStorage.getItem(KEY)).toBeTruthy();
    await act(async()=>{reset()!.click()});
    expect(window.sessionStorage.getItem(KEY)??'').toBe('');
  });

  it('reloads the list once, unfiltered',async()=>{
    await openJournal('/journal?style=red');
    const before=journalCalls().length;
    await act(async()=>{reset()!.click()});
    const after=journalCalls().slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every(url=>!url.includes('style='))).toBe(true);
  });

  it('does not resurrect a search that was restored from session memory',async()=>{
    // Repro: search for "rosado", open a wine, then return through a bare
    // Journal route. The remembered query is restored with <Navigate>. Before
    // this regression fix that initial restore snapshot stayed live forever,
    // so Reset made the URL empty and immediately triggered the same restore a
    // second time. The box was blank but the results still carried query=rosado.
    window.sessionStorage.setItem(KEY,'query=rosado');
    await openJournal('/journal');
    expect(search()).toBe('?query=rosado');
    expect((host!.querySelector('input[type=search]') as HTMLInputElement).value).toBe('rosado');

    const before=journalCalls().length;
    await act(async()=>{reset()!.click()});
    await settled(()=>search()===''&&reset()===undefined);

    expect(search()).toBe('');
    expect((host!.querySelector('input[type=search]') as HTMLInputElement).value).toBe('');
    expect(reset()).toBeUndefined();
    expect(window.sessionStorage.getItem(KEY)??'').toBe('');
    const after=journalCalls().slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every(url=>!url.includes('query='))).toBe(true);
  });
});

describe('resetting the filters',()=>{
  it('clears the month as well as the search, and it stays cleared',async()=>{
    // Reported: type a wine name, pick a month, press Reset - the name goes and
    // the month stays. Reset must also cancel any pending search commit.
    vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({items:[],nextOffset:null,total:0}),
      {status:200,headers:{'content-type':'application/json'}})));
    vi.resetModules();
    const {LibraryPage}=await import('../../src/features/wines/LibraryPage');
    host=document.createElement('div');document.body.appendChild(host);root=createRoot(host);
    await act(async()=>{root!.render(<MemoryRouter initialEntries={['/journal']}><LibraryPage/></MemoryRouter>)});

    const setValue=async(el:HTMLInputElement,value:string)=>{
      const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value')!.set!;
      await act(async()=>{setter.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}))});
    };
    await setValue(host.querySelector('input[type=search]') as HTMLInputElement,'chambertin');
    // Reset only appears once a filter is actually committed, so it is the
    // signal that the debounce has landed.
    await settled(()=>[...host!.querySelectorAll('button')].some(button=>button.textContent==='Reset filters'));
    await setValue(host.querySelector('.filter-month input') as HTMLInputElement,'2026-08');
    expect((host.querySelector('.filter-month input') as HTMLInputElement).value).toBe('2026-08');

    const reset=[...host.querySelectorAll('button')].find(button=>button.textContent==='Reset filters')!;
    await act(async()=>{reset.dispatchEvent(new MouseEvent('click',{bubbles:true}))});
    await settled(()=>(host!.querySelector('input[type=search]') as HTMLInputElement).value===''
      &&(host!.querySelector('.filter-month input') as HTMLInputElement).value==='');

    expect((host.querySelector('input[type=search]') as HTMLInputElement).value).toBe('');
    expect((host.querySelector('.filter-month input') as HTMLInputElement).value).toBe('');
  });
});

describe('returning to a remembered search',()=>{
  it('puts the search back in the box, not only in the URL',async()=>{
    // Reported: the results were still the earlier search, but the search bar
    // was empty - a journal reading "19 matching wines" with nothing typed.
    const urls:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
      urls.push(String(url));
      return new Response(JSON.stringify({items:[],nextOffset:null,total:19}),
        {status:200,headers:{'content-type':'application/json'}});
    }));
    sessionStorage.setItem(KEY,'query=chambertin');
    vi.resetModules();
    const {LibraryPage}=await import('../../src/features/wines/LibraryPage');
    host=document.createElement('div');document.body.appendChild(host);root=createRoot(host);
    await act(async()=>{root!.render(<MemoryRouter initialEntries={['/journal']}><LibraryPage/></MemoryRouter>)});
    await settled(()=>(host!.querySelector('input[type=search]') as HTMLInputElement)?.value==='chambertin');

    expect((host.querySelector('input[type=search]') as HTMLInputElement).value).toBe('chambertin');
    expect(urls.filter(url=>url.includes('/api/journal')||url.includes('/api/wines'))).toHaveLength(1);
  });
});

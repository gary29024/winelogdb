// @vitest-environment jsdom
import { act } from 'react';
import { createRoot,type Root } from 'react-dom/client';
import { MemoryRouter,Route,Routes } from 'react-router-dom';
import { afterEach,describe,expect,it,vi } from 'vitest';

declare global{var IS_REACT_ACT_ENVIRONMENT:boolean}
globalThis.IS_REACT_ACT_ENVIRONMENT=true;

const journalWine=(imageIds:string[]=[])=>({
  id:'w1',producer:'Schödl',wineName:'Steinberg Grüner Veltliner',vintage:2023,
  country:'Austria',region:'Weinviertel',appellation:null,grapes:['Grüner Veltliner'],
  wineStyle:'white',tastingName:null,venue:null,favorite:false,rating:null,
  tastingDate:'2026-05-01',imageIds,createdAt:'2026-05-01T00:00:00.000Z'
});

let root:Root|null=null,host:HTMLDivElement|null=null;
const flush=()=>act(async()=>{await new Promise(resolve=>setTimeout(resolve,0))});

afterEach(()=>{
  act(()=>root?.unmount());host?.remove();root=null;host=null;
  vi.restoreAllMocks();vi.unstubAllGlobals();window.sessionStorage.clear();window.localStorage.clear();
});

async function render(url:string,fetcher:ReturnType<typeof vi.fn>){
  vi.stubGlobal('fetch',fetcher);vi.stubGlobal('scrollTo',vi.fn());vi.resetModules();
  const {LibraryPage}=await import('../../src/features/wines/LibraryPage');
  host=document.createElement('div');document.body.appendChild(host);root=createRoot(host);
  await act(async()=>{root!.render(<MemoryRouter initialEntries={[url]}><Routes><Route path="/journal" element={<LibraryPage/>}/></Routes></MemoryRouter>)});
  await flush();return host;
}

describe('Journal on the shared loader',()=>{
  const reply=(body:unknown)=>new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});
  const pageOf=(total:number,offset=0)=>({items:[journalWine()],nextOffset:offset+36<total?offset+36:null,total});

  it('shows the list at once on coming back, and checks it in the background',async()=>{
    let waiting:(()=>void)|undefined,calls=0;
    const fetcher=vi.fn(async()=>{
      // The first visit is answered; the second visit's check is held back.
      if(++calls>1)await new Promise<void>(resolve=>{waiting=resolve});
      return reply(pageOf(1));
    });
    const page=await render('/journal',fetcher);
    expect(page.querySelectorAll('.journal-card')).toHaveLength(1);
    act(()=>root!.unmount());
    // Opening a wine and coming back mounts the page afresh.
    const {LibraryPage}=await import('../../src/features/wines/LibraryPage');
    root=createRoot(host!);
    await act(async()=>{root!.render(<MemoryRouter initialEntries={['/journal']}><Routes><Route path="/journal" element={<LibraryPage/>}/></Routes></MemoryRouter>)});
    expect(host!.textContent).not.toContain('Pouring your collection');
    expect(host!.querySelectorAll('.journal-card')).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    waiting?.();await flush();
  });

  it('keeps the page on screen, with the reason beside it, when the next page cannot be loaded',async()=>{
    const fetcher=vi.fn(async(url:string)=>{
      const offset=Number(new URL(String(url),'https://x').searchParams.get('offset')||0);
      return offset?new Response(JSON.stringify({error:'Journal is busy'}),{status:503,headers:{'content-type':'application/json'}}):reply(pageOf(73));
    });
    const page=await render('/journal',fetcher);
    const next=[...page.querySelectorAll('.journal-pagination button')].find(button=>button.textContent?.includes('Next')) as HTMLButtonElement;
    await act(async()=>{next.click()});await flush();
    expect(page.querySelectorAll('.journal-card')).toHaveLength(1);
    expect(page.querySelector('.journal-page-error')?.textContent).toContain('Journal is busy');
  });

  it('returns to the last page that still exists when the page asked for is gone',async()=>{
    const fetcher=vi.fn(async(url:string)=>{
      const offset=Number(new URL(String(url),'https://x').searchParams.get('offset')||0);
      return reply(offset>=72?{items:[],nextOffset:null,total:40}:pageOf(40,offset));
    });
    const page=await render('/journal?offset=72',fetcher);await flush();
    expect((page.querySelector('[aria-label="Journal page number"]') as HTMLInputElement).value).toBe('2');
    expect(page.querySelectorAll('.journal-card')).toHaveLength(1);
    expect(fetcher.mock.calls.map(([url])=>new URL(String(url),'https://x').searchParams.get('offset'))).toEqual(['72','36']);
  });
});

describe('Journal result navigation',()=>{
  it('shows the filtered record count and supports direct page entry',async()=>{
    const fetcher=vi.fn(async(url:string)=>{
      const offset=Number(new URL(String(url),'https://x').searchParams.get('offset')||0);
      return new Response(JSON.stringify({items:[journalWine()],nextOffset:offset+36<73?offset+36:null,total:73}),{status:200,headers:{'content-type':'application/json'}});
    });
    const page=await render('/journal?query=Austria',fetcher);
    expect(page.querySelector('.journal-result-count')?.textContent).toContain('73 matching wines');
    // Reset sits with what is narrowing the list, not among the controls.
    expect(page.querySelector('.journal-filter-chips .journal-filter-reset')).not.toBeNull();
    const input=page.querySelector('[aria-label="Journal page number"]') as HTMLInputElement;
    await act(async()=>{const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value')!.set!;setter.call(input,'3');input.dispatchEvent(new Event('input',{bubbles:true}))});
    await act(async()=>{page.querySelector('.journal-page-picker')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))});
    await flush();
    expect(fetcher.mock.calls.some(([url])=>new URL(String(url),'https://x').searchParams.get('offset')==='72')).toBe(true);
    expect((page.querySelector('[aria-label="Journal page number"]') as HTMLInputElement).value).toBe('3');
    expect(page.querySelector('.journal-page-picker')?.textContent).toContain('of 3');
  });

  it('shows a zero result count after a filter finds nothing',async()=>{
    const fetcher=vi.fn(async()=>new Response(JSON.stringify({items:[],nextOffset:null,total:0}),{status:200,headers:{'content-type':'application/json'}}));
    const page=await render('/journal?country=Austria',fetcher);
    expect(page.querySelector('.journal-result-count')?.textContent).toContain('0 matching wines');
  });

  it('keeps an already-loaded photo mounted when selection mode opens',async()=>{
    const NativeURL=URL;
    class ImageURL extends NativeURL{
      static createObjectURL(){return 'blob:wine-photo'}
      static revokeObjectURL(){}
    }
    vi.stubGlobal('URL',ImageURL);
    const fetcher=vi.fn(async(url:string)=>String(url).startsWith('/api/images/')
      ?new Response(new Blob(['photo'],{type:'image/jpeg'}),{status:200})
      :new Response(JSON.stringify({items:[journalWine(['image-select-cache'])],nextOffset:null,total:1}),{status:200,headers:{'content-type':'application/json'}}));
    const page=await render('/journal',fetcher);await flush();
    const loadedImage=page.querySelector('img.journal-wine-thumb');
    const selectionMark=page.querySelector('.journal-select-mark') as HTMLSpanElement;
    expect(loadedImage).not.toBeNull();
    expect(selectionMark.style.display).toBe('none');
    const imageCalls=()=>fetcher.mock.calls.filter(([url])=>String(url).startsWith('/api/images/')).length;
    expect(imageCalls()).toBe(1);
    const select=[...page.querySelectorAll('button')].find(button=>button.textContent==='Select')!;
    await act(async()=>{select.dispatchEvent(new MouseEvent('click',{bubbles:true}))});await flush();
    expect(page.querySelector('img.journal-wine-thumb')).toBe(loadedImage);
    expect(page.querySelector('.journal-select-mark')).toBe(selectionMark);
    expect(selectionMark.style.display).toBe('grid');
    // The selection has a bar of its own; Select and the layout step aside until Done.
    expect(page.querySelector('.journal-selection-bar')?.textContent).toContain('0 selected');
    expect(page.querySelector('.journal-select-toggle,.journal-view-toggle')).toBeNull();
    expect(imageCalls()).toBe(1);
  });
});

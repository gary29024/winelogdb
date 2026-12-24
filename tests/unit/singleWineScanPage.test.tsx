// @vitest-environment jsdom
import { act } from 'react';
import { lwinReferenceFixture } from './support/lwinReferenceFixture';
import { createRoot,type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach,describe,expect,it,vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { File as NodeFile } from 'node:buffer';
import { FormData as NodeFormData,Request as NodeRequest,Response as NodeResponse } from 'undici';


/**
 * FormData, File, Request and Response from one realm, as a browser has them.
 *
 * apiFetch serializes a FormData body once - the quote and the run must send
 * byte-identical bodies or the server refuses the quote - and it does that by
 * constructing a Request. Node 24 brand-checks the body: a FormData from any
 * other realm is not recognised as one and is stringified to "[object FormData]"
 * instead of multipart. Mixing jsdom's FormData with Node's internal Request
 * silently produced a 17-byte text/plain body. One realm keeps the test honest.
 */
function stubOneRealm(){
  vi.stubGlobal('File',NodeFile);vi.stubGlobal('FormData',NodeFormData);
  vi.stubGlobal('Request',NodeRequest);vi.stubGlobal('Response',NodeResponse);
}

declare global{var IS_REACT_ACT_ENVIRONMENT:boolean}
globalThis.IS_REACT_ACT_ENVIRONMENT=true;

// The two steps that need a real browser: EXIF parsing and canvas resizing.
// Everything between choosing a photo and seeing the review is the page's own.
vi.mock('../../src/features/uploads/prepareImage',()=>({
  prepareRecognitionImage:vi.fn(async(file:File)=>({file,width:1200,height:1600}))
}));
vi.mock('../../src/features/uploads/photoMetadata',()=>({
  extractPhotoMetadata:vi.fn(async()=>({capturedAt:'2026-08-20T18:30:00.000Z',latitude:null,longitude:null,source:'exif'}))
}));

const recognized={
  producer:'Domaine Dujac',wineName:'Morey-Saint-Denis 1er Cru',vintage:2019,
  country:'France',region:'Burgundy',appellation:'Morey-Saint-Denis 1er Cru',
  style:'red',confidence:0.91,recognitionDurationMs:4200,requestId:'8af82b07-318d-40fa-aaf2-ef0afd4eba1e'
};

let root:Root|null=null,host:HTMLDivElement|null=null;
const calls:{url:string;body:FormData}[]=[];

async function render(state?:unknown,recognitionPayload:unknown=recognized){
  stubOneRealm();
  calls.length=0;
  vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
    if(String(url).startsWith('/api/credits/quotes'))return Response.json({id:'quote',total:0,available:100,units:[]});
    if(String(url)==='/api/recognition')calls.push({url:String(url),body:await new Request(new URL(url,location.origin),init).formData()});
    return new Response(JSON.stringify(recognitionPayload),{status:200,headers:{'content-type':'application/json'}});
  }));
  let previews=0;
  vi.stubGlobal('URL',Object.assign(globalThis.URL,{createObjectURL:()=>`blob:preview-${++previews}`,revokeObjectURL:()=>{}}));
  const {UploadPage}=await import('../../src/features/uploads/UploadPage');
  host=document.createElement('div');
  document.body.appendChild(host);
  root=createRoot(host);
  await act(async()=>{root!.render(
    <MemoryRouter initialEntries={[{pathname:'/upload',state}]}><UploadPage/></MemoryRouter>)});
  return host;
}

const button=(text:string)=>[...host!.querySelectorAll('button')].find(b=>b.textContent?.trim()===text);
const click=async(el:HTMLElement)=>{await act(async()=>{el.click()});await waitFor(()=>expect(host!.textContent).not.toContain('Identifying…'))};
const pick=async(...names:string[])=>{
  const input=host!.querySelector('input[type=file]') as HTMLInputElement;
  const files=names.map(name=>new File([new Uint8Array([1,2,3])],name,{type:'image/jpeg'}));
  Object.defineProperty(input,'files',{configurable:true,value:files});
  await act(async()=>{input.dispatchEvent(new Event('change',{bubbles:true}))});
};

afterEach(()=>{
  act(()=>root?.unmount());
  host?.remove();root=null;host=null;
  vi.unstubAllGlobals();
});

describe('the single wine page',()=>{
  it('opens ready to be used, with nothing handed to it',async()=>{
    // It used to be reached only from the bottom sheet, which opened the file
    // chooser first and passed the files through route state. Now Single Wine
    // navigates here with nothing, so the page has to stand on its own.
    await render();
    expect(host!.querySelector('.photo-source-card h2')?.textContent).toBe('Scan a wine');
    expect(button('Scan Wine')).toBeTruthy();
    expect(host!.querySelector('input[type=file]')).toBeTruthy();
    expect(host!.querySelectorAll('.upload-list li')).toHaveLength(0);
  });

  it('prepares the photos it is given and says they are ready',async()=>{
    await render();
    await pick('front.jpg','back.jpg');
    expect(host!.querySelector('.scan-summary strong')?.textContent).toBe('2 photos selected');
    const rows=[...host!.querySelectorAll('.upload-list li')];
    expect(rows).toHaveLength(2);
    expect(rows.map(row=>row.querySelector('strong')?.textContent)).toEqual(['Primary label','Additional label 2']);
    expect(rows.every(row=>row.textContent?.includes('ready to identify'))).toBe(true);
    expect(rows[0].textContent).not.toContain('Photo date:');
    expect(button('Identify this wine')?.disabled).toBe(false);
  });

  it('sends both photos as one bottle and shows the review',async()=>{
    await render();
    await pick('front.jpg','back.jpg');
    await click(button('Identify this wine')!);

    // Filtered rather than counted: the review mounts WineForm, which reads
    // /api/tastings/active for its prefill. What matters here is that the two
    // photos went up as one bottle in one recognition request.
    const recognitions=calls.filter(call=>call.url==='/api/recognition');
    expect(recognitions).toHaveLength(1);
    expect(recognitions[0].body.getAll('images')).toHaveLength(2);
    expect(JSON.parse(recognitions[0].body.get('metadata') as string)).toHaveLength(2);

    expect(host!.querySelector('.review h2')?.textContent).toBe('Identification Results');
    expect(host!.textContent).toContain('Successfully identified');
    expect(host!.textContent).not.toContain('4.2s');
    expect(host!.textContent).not.toContain('Support ID');
    expect(button('Identification completed')?.disabled).toBe(true);
    await click(button('Identification completed')!);
    expect(calls).toHaveLength(1);
    await pick('new.jpg');
    expect(button('Identify this wine')?.disabled).toBe(false);
    await click(button('Identify this wine')!);
    const producer=host!.querySelector('.review input') as HTMLInputElement;
    expect(producer.value).toBe('Domaine Dujac');
  });

  it('says why a scan is refused, and takes the photo along when the wine is added by hand',async()=>{
    await render();
    const fetchMock=globalThis.fetch as ReturnType<typeof vi.fn>,passThrough=fetchMock.getMockImplementation()!;
    const usedUp='Single wine scan: you’ve used all 20 runs for this week. You get more on Monday. You can still add wines by hand.';
    fetchMock.mockImplementation(async(url:string,init?:RequestInit)=>String(url).startsWith('/api/credits/quotes')?Response.json({error:usedUp},{status:429}):passThrough(url,init));
    await pick('front.jpg');
    expect(button('Add it by hand with this photo')).toBeUndefined();
    await click(button('Identify this wine')!);
    expect(host!.querySelector('.scan-error')?.textContent).toBe(usedUp);
    expect(calls).toHaveLength(0);
    await click(button('Add it by hand with this photo')!);
    expect(host!.querySelector('.review h2')?.textContent).toBe('Add the wine yourself');
    expect((host!.querySelector('.review input') as HTMLInputElement).value).toBe('');
    expect(host!.textContent).toContain('1 photo will be saved');
    expect(button('Identify this wine')).toBeUndefined();
    // Other photos start over.
    await pick('another.jpg');
    expect(host!.querySelector('.review')).toBeNull();
    expect(button('Identify this wine')?.disabled).toBe(false);
  });

  it('shows the labels being scanned while it waits, then puts the list back',async()=>{
    await render();
    await pick('front.jpg','back.jpg');
    let answer:(response:Response)=>void=()=>{};
    const fetchMock=globalThis.fetch as ReturnType<typeof vi.fn>;
    const passThrough=fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async(url:string,init?:RequestInit)=>String(url)==='/api/recognition'
      ?new Promise<Response>(resolve=>{answer=resolve}):passThrough(url,init));
    await act(async()=>{button('Identify this wine')!.click()});

    // While it is out: both labels under a sweep, a moving bar, and no list.
    expect(host!.querySelectorAll('.scan-stage-photo')).toHaveLength(2);
    expect(host!.querySelectorAll('.scan-stage .scan-beam')).toHaveLength(2);
    expect(host!.querySelector('.scan-stage [role=progressbar]')).toBeTruthy();
    expect(host!.querySelector('.scan-progress-step')?.textContent).toBe('Reading the label…');
    expect(host!.querySelector('.upload-list')).toBeNull();

    await act(async()=>{answer(new Response(JSON.stringify(recognized),{status:200,headers:{'content-type':'application/json'}}))});
    await waitFor(()=>expect(host!.querySelector('.review h2')?.textContent).toBe('Identification Results'));
    expect(host!.querySelector('.scan-stage')).toBeNull();
    expect(host!.querySelectorAll('.upload-list li')).toHaveLength(2);
  });

  it('ignores WineLog credit transport metadata on a member recognition response',async()=>{
    await render(undefined,{...recognized,creditOperationId:'operation-1',creditSettlement:{status:'complete',captured:0,reserved:0}});
    await pick('front.jpg','back.jpg');
    await click(button('Identify this wine')!);
    expect(host!.querySelector('.scan-error')).toBeNull();
    expect(host!.querySelector('.review h2')?.textContent).toBe('Identification Results');
    expect((host!.querySelector('.review input') as HTMLInputElement).value).toBe('Domaine Dujac');
  });

  it('reviews a two-label scan with server-added LWIN metadata',async()=>{
    await render(undefined,{...recognized,lwinReference:lwinReferenceFixture,lwin7:lwinReferenceFixture.lwin7,
      identityMatchStatus:'matched',identityMatchConfidence:1,creditOperationId:'operation-1',creditSettlement:{status:'complete'}});
    await pick('front.jpg','back.jpg');
    await click(button('Identify this wine')!);
    expect(host!.querySelector('.scan-error')).toBeNull();
    expect(host!.querySelector('.review h2')?.textContent).toBe('Identification Results');
    expect((host!.querySelector('.review input') as HTMLInputElement).value).toBe('Domaine Dujac');
    expect([...host!.querySelectorAll('.upload-list li')].every(row=>row.textContent?.includes('Successfully identified'))).toBe(true);
    expect(calls).toHaveLength(1);expect(calls[0].body.getAll('images')).toHaveLength(2);
  });

  it('says so when recognition fails instead of leaving the page still',async()=>{
    await render();
    await pick('front.jpg');
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response(JSON.stringify({error:'Gemini is unavailable',requestId:'abc'}),{status:503}));
    await click(button('Identify this wine')!);
    expect(host!.querySelector('.scan-error')?.textContent).toBe('Gemini is unavailable · Support ID abc');
    expect(host!.querySelector('.review')).toBeNull();
    expect(host!.querySelector('.scan-error')!.compareDocumentPosition(host!.querySelector('.upload-list')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(host!.querySelector('.upload-list')!.textContent).not.toContain('Support ID');
    expect(button('Identify this wine')?.disabled).toBe(false);
  });
});

import {json} from "./viewer.js";

export class Playback {
  constructor(viewer, cameraButtons, onFrame, onState) {
    this.viewer=viewer;
    this.buttons=cameraButtons;
    this.onFrame=onFrame;
    this.onState=onState;
    this.images=new Map();
    this.index=0;
    this.camera=null;
    this.playing=false;
    this.request=0;
    this.sequence=0;
  }

  async open(url) {
    this.close();
    this.url=new URL(url,document.baseURI);
    const meta=await json(this.url);
    const response=await fetch(new URL(meta.frames_file,this.url));
    if(!response.ok)throw new Error("缺少该记录的状态文件");
    const array=new Float32Array(await response.arrayBuffer());
    if(!meta.frames.length||array.length!==meta.stride_floats*meta.frames.length||
      meta.body_count!==this.viewer.data.bodies.length||meta.version!==this.viewer.data.version) {
      throw new Error("该记录与模型版本或状态尺寸不匹配");
    }
    this.meta=meta;
    this.values=array;
    this.onState?.(this);
  }

  setCamera(key) {
    this.camera=key||null;
    for(const button of this.buttons)button.setAttribute("aria-pressed",String(button.dataset.camera===this.camera));
    const parent=this.buttons[0].parentElement;
    parent.style.gridTemplateColumns=this.camera?this.buttons.map(b=>b.dataset.camera===this.camera?"1.72fr":"1fr").join(" "):"";
  }

  get duration() { return this.meta?.frames.at(-1).time_s||0; }
  get frame() { return this.meta?.frames[this.index]||null; }

  nearest(seconds) {
    const frames=this.meta.frames;
    let lo=0,hi=frames.length-1;
    while(lo<hi) {
      const mid=Math.floor((lo+hi)/2);
      if(frames[mid].time_s<seconds)lo=mid+1;else hi=mid;
    }
    return lo>0&&seconds-frames[lo-1].time_s<frames[lo].time_s-seconds?lo-1:lo;
  }

  atlas(index) {
    if(!this.meta?.rgb_directory)return Promise.resolve(null);
    if(this.images.has(index))return this.images.get(index);
    const url=new URL(`${this.meta.rgb_directory}/${String(index).padStart(5,"0")}.webp`,this.url);
    const result=fetch(url).then(response=>{
      if(!response.ok)throw new Error("该帧 RGB 缺失");
      return response.blob();
    }).then(blob=>createImageBitmap(blob)).catch(()=>null);
    this.images.set(index,result);
    if(this.images.size>12) {
      const oldest=this.images.keys().next().value;
      this.images.get(oldest).then(image=>image?.close());
      this.images.delete(oldest);
    }
    return result;
  }

  async seek(index) {
    if(!this.meta)return;
    const meta=this.meta;
    const token=++this.request;
    const frameIndex=Math.min(meta.frames.length-1,Math.max(0,Math.trunc(index)));
    const image=await this.atlas(frameIndex);
    if(token!==this.request||this.meta!==meta)return;
    this.index=frameIndex;
    this.viewer.replayPose(this.values,frameIndex,meta);
    const frame=this.frame;
    this.viewer.showEdge(frame.markers.includes("最大边应变")?frame.metrics.edge:null);
    for(const button of this.buttons) {
      const canvas=button.querySelector("canvas");
      const ctx=canvas.getContext("2d");
      const r=meta.cameras[button.dataset.camera];
      if(r&&image) {
        canvas.width=r.width;
        canvas.height=r.height;
        ctx.drawImage(image,r.x,r.y,r.width,r.height,0,0,r.width,r.height);
        canvas.dataset.time=String(frame.time_s);
      } else {
        canvas.width=320;canvas.height=200;ctx.fillStyle="#122019";
        ctx.fillRect(0,0,320,200);ctx.fillStyle="#c8d6ce";ctx.font="16px sans-serif";
        ctx.fillText("此帧没有可用 RGB",72,100);
        delete canvas.dataset.time;
      }
    }
    this.onFrame?.(this,Boolean(image));
    if(this.playing&&frameIndex+1<meta.frames.length)this.atlas(frameIndex+1);
  }

  pause() {
    this.playing=false;
    ++this.sequence;
    ++this.request;
    this.onState?.(this);
  }

  play(speed) {
    if(!this.meta||this.playing)return;
    this.playing=true;
    const token=++this.sequence;
    if(this.index===this.meta.frames.length-1)this.index=-1;
    this.onState?.(this);
    const next=async()=>{
      if(!this.playing||token!==this.sequence||!this.meta)return;
      const i=this.index+1;
      const start=performance.now();
      await this.seek(i);
      if(!this.playing||token!==this.sequence)return;
      if(i>=this.meta.frames.length-1) { this.pause();return; }
      const target=(this.meta.frames[i+1].time_s-this.meta.frames[i].time_s)*1000/speed();
      setTimeout(next,Math.max(0,target-(performance.now()-start)));
    };
    void next();
  }

  close() {
    this.pause();
    this.meta=null;
    this.values=null;
    this.index=0;
    for(const value of this.images.values())value.then(bitmap=>bitmap?.close());
    this.images.clear();
    this.setCamera(null);
  }

  mark(key) {
    return this.meta.frames.flatMap((row,i)=>row.markers.map(label=>({index:i,label,time:row.time_s})));
  }
}

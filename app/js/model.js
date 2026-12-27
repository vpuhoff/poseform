const defaults={body:100,hands:100,face:100,mirror:false,sex:0,texture:true,bones:false},state={...defaults}
let rig,B,parts,model,indices,pose,refData,prepared,ground=0
const demoData={points:{0:[557,219],11:[702,371],12:[402,344],13:[835,507],14:[215,283],15:[725,628],16:[397,218],17:[669,650],18:[459,221],19:[655,597],20:[494,169],21:[692,584],22:[458,236],23:[666,747],24:[513,755],25:[643,1061],26:[318,1059],27:[612,1382],28:[107,1378],31:[603,1460],32:[46,1440]},expr:{mouthSmileLeft:.68,mouthSmileRight:.72,eyeSquintLeft:.23,eyeSquintRight:.23,browInnerUp:.1},head:[-.03,0,.012],sample:true}
for(let p of Object.values(demoData.points)){p[0]/=1024;p[1]/=1536;p.push(0)}
async function loadModel(){
 let res=await fetch('static/model.json.gz')
 if(!res.ok)throw Error('static/model.json.gz')
 let stream=res.body.pipeThrough(new DecompressionStream('gzip'))
 let [joints,meshes]=await new Response(stream).json()
 rig=joints.map(([name,parent,r])=>({name,parent,r}));B=Object.fromEntries(rig.map(b=>[b.name,b]));parts=meshes
}
function fit(male,p,name){
 let [x,y,z]=p;if(!male)return p
 const f=clamp((y-1.05)/.38)*clamp((1.72-y)/.18),side=clamp((Math.abs(x)-.145)/.055)
 let sign=Math.sign(x)
 if(Math.abs(x)>.20&&y<1.61)x+=.045*sign
 else x*=1+.27*f+.06*clamp((y-1.03)/.13)*clamp((1.56-y)/.18)+.1*clamp((y-1.61)/.09)
 if(name==='Top'&&y>1.19&&z>.06)z-=.043*Math.exp(-((y-1.43)**2)/.009)*(1-side)*clamp((z-.06)/.045)
 if(name==='Head'&&y<1.73){x*=1+.20*clamp((1.73-y)/.055);y-=.008*clamp((1.69-y)/.05)}
 if(name==='Head'&&z>.075&&y>1.68&&y<1.79)z+=.004*Math.exp(-((y-1.758)**2)/.0003)
 if(name==='Hair'){let base=1.75-.07*clamp((.08-z)*6);y=base+(y-base)*(y<base?.19:.94);z*=.84}
 return [x,y*1.035,z]
}
function geometry(){
 prepared=state.sex
 for(let b of rig)b.rest=fit(state.sex,b.r)
 let verts=[],idx=[]
 for(let [name,rows,faces] of parts){
  if(state.sex&&['Earrings','Fingernails','Hair','Bottom'].includes(name))continue
  let offset=verts.length
  for(let a of rows)verts.push({v:fit(state.sex,a.slice(0,3),name),n:a.slice(3,6),uv:a.slice(6,8),skin:a.slice(8),group:name})
  for(let t of faces)idx.push(offset+t)
 }
 if(state.sex)tailor(verts,idx)
 model=verts;indices=new Uint16Array(idx)
}
function tailor(verts,idx){
 let bone=n=>rig.indexOf(B[n])
 function surface(rows,fn,n=40){
 let start=verts.length
 for(let row=0;row<rows;row++)for(let i=0;i<=n;i++){
  let a=i/n*Math.PI*2
  let [v,normal,uv,skin]=fn(row,a)
  verts.push({v,n:unit(normal),uv,skin,group:'Tailored'})
  if(row&&i){let j=start+row*(n+1)+i;idx.push(j-n-2,j-n-1,j,j-n-2,j,j-1)}
 }
 }
 let profile=[[.126,.052,.063,0],[.15,.056,.066,0],[.18,.052,.061,0],[.21,.059,.065,0],[.24,.055,.064,0],[.38,.066,.075,0],[.49,.067,.073,.1],[.53,.069,.076,.5],[.56,.068,.077,.89],[.63,.075,.081,1],[.74,.086,.093,1],[.88,.093,.119,1],[.95,.094,.132,1],[1.02,.092,.133,.9],[1.08,.084,.116,.46],[1.13,.072,.111,.15],[1.146,.078,.121,0],[1.164,.078,.119,0],[1.178,.068,.108,0]]
 for(let sign of [1,-1]){
 let s=sign>0?'L_':'R_'
 surface(profile.length,(i,a)=>{
 let [y,rx,rz,t]=profile[i],x=.097-.018*y,k=clamp((y-.935)/.16),r=clamp((y-1.02)/.12)
 let sn=Math.sin(a),cs=Math.cos(a),cx=sign*x+rx*sn,cz=rz*cs
 let h=sign*sn
 if(y>.92){cx=sign*((1+h)*(.086-r*.002)-.006);cz=rz*cs*Math.sqrt((1.1+h+1)/(1.08+h))}
 let w=clamp((y-1.00)/.135)
 let skin=y<.91?[bone(s+'Calf'),1-t,bone(s+'Thigh'),t]:[bone(s+'Thigh'),1-w,bone('Pelvis'),w]
 return [[cx,y*1.035,cz*.92-.007], [sn*(1-k*.5)+k*sign*.45,.03,cs],[.08+.11*i/profile.length,.709+.038*a/6.29],skin]
 })
 }
 surface(19,(i,a)=>{
 let s=Math.sin(a),c=Math.cos(a),t=i/18,edge=1.36+.84*clamp(.5-.78*c)+.04*Math.cos(4*a),b=(1-t)*edge
 let tuft=.014*Math.max(0,c)*Math.sin(b*2.1)+.003*Math.sin(11*a+b*3)*Math.sin(b)
 let v=[.098*Math.sin(b)*s+.017*t*t,(1.756+(.136+tuft)*Math.cos(b))*1.035,-.005+(.115+tuft)*Math.sin(b)*c]
 return [v,[s*Math.sin(b),Math.cos(b),c*Math.sin(b)],[.024+.43*a/6.29,.202-.15*t],[bone('Head'),1]]
 },60)
}

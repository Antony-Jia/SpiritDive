import numpy as np, subprocess as sp
from scipy.io.wavfile import write
from scipy.signal import butter,sosfilt
sr=48000
n=int(sr*79.81)
mix=np.zeros((n,2))
rng=np.random.default_rng(31)
def play(start,d,p,amp,pan,kind):
 i=int(start*sr)
 if i>=n:return
 t=np.arange(min(n-i,int(d*sr)))/sr
 w=2*np.pi*440*2**((p-69)/12)*t
 if kind=='pad':v=(np.sin(w)+.55*np.sin(w*1.003)+.15*np.sin(2*w))*(1-np.exp(-3*t))*np.exp(-.49*t)
 if kind=='key':v=(np.sin(w)+.28*np.sin(2*w)+.12*np.sin(3*w))*np.exp(-3*t)*(1-np.exp(-120*t))
 if kind=='bass':v=(np.sin(w)+.19*np.sin(2*w))*np.exp(-1.6*t)*(1-np.exp(-25*t))
 if kind=='kick':v=np.sin(2*np.pi*(51*t+1.6*(1-np.exp(-34*t))))*np.exp(-13*t)
 if kind=='hat':v=sosfilt(butter(2,7300,fs=sr,btype='high',output='sos'),rng.normal(size=len(t)))*np.exp(-50*t)
 v*=np.minimum(1,(d-t)*6)
 mix[i:i+len(t)]+=amp*v[:,None]*np.sqrt([1-pan,1+pan])
b=.625
for j in range(32):
 root,ch=[(38,[57,61,64,66]),(33,[56,59,61,64]),(35,[54,57,61,64]),(31,[54,57,59,62])][j%4]
 if j==31:root,ch=38,[54,57,61,64]
 a=j*4*b
 for k,p in enumerate(ch):play(a+k*.05,5,p,.16,k*.36-.54,'pad')
 play(a,2.4,root,.34,0,'bass')
 if 2<=j<30:
  for m in [0,2]:play(a+m*b,.38,36,.32,0,'kick')
  for m in [.5,1.5,2.5,3.5]:play(a+m*b,.13,60,.044,.32,'hat')
 for m,k in ([(0,1),(1.5,3),(2.5,2)] if j%2==0 else [(0,0),(2,2)]):
  if j==31 and m:continue
  p=ch[k]+(12 if j%8 in [0,1,6] else 0)
  play(a+m*b,2,p,.19,-.22,'key')
  play(a+(m+.75)*b,2,p,.045,.55,'key')
t=np.arange(n)/sr
mix*=np.clip(np.minimum(t/.8,(79.75-t)/2.8),0,1)[:,None]
mix*=.019/np.sqrt(np.mean(mix**2))
write('music.wav',sr,(mix*32767).astype('int16'))
def run(*args):sp.run(['ffmpeg','-v','error','-y',*args],check=True)
run('-i','SpiritDive.mp4','-i','music.wav','-filter_complex','[0:a]aresample=48000,aformat=channel_layouts=stereo,asplit=2[v][sc];[1:a][sc]sidechaincompress=threshold=0.012:ratio=3:attack=25:release=450:makeup=1[bg];[v][bg]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.92:level=0:latency=1[out]','-map','0:v','-map','[out]','-c:v','copy','-c:a','aac','-b:a','192k','-movflags','+faststart','SpiritDive-music.mp4')
run('-xerror','-i','SpiritDive-music.mp4','-f','null','NUL')
for f in ['SpiritDive.mp4','SpiritDive-music.mp4']:
 x=np.frombuffer(sp.check_output(['ffmpeg','-v','error','-i',f,'-ac','1','-ar','48000','-f','f32le','-']),np.float32)
 print(f,len(x)/sr,20*np.log10(np.std(x)),np.max(abs(x)))
 if f.startswith('SpiritDive.'):y=x
 else:print('difference dB',20*np.log10(np.std(x[:n-4800]-y[:n-4800])))


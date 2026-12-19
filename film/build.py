from PIL import Image,ImageDraw,ImageFont
import subprocess as sp,re,functools
ui=Image.open('ui.png').convert('RGB')
lines=['一张十六 G 显存的显卡，能让语音助手一边聊天，一边查网页吗？']+open('voice.py',encoding='utf-8-sig').read().split('"""')[1].splitlines()
titles=['16 GB 显存，边聊边查网页','同一句话，分两路处理','听懂「再查一下」和「不对」','从网页到一句口语回答','什么时候该停下来听？','说话时，怎么同时发指令？','为什么照稿念反而会漏字？','下一步，把三个动作分开']
rows=[
['Windows  /  RTX 4060 Ti 16 GB','MiniCPM-o 4.5   +   Jev   +   Pi'],
['声音   →   MiniCPM-o 4.5','文字   →   Jev 语义路由'],
['新任务     帮我查查这张显卡','追问        那功耗呢？','纠错        不对，我说的是 Ti 版'],
['预录 WAV    先回应用户','Pi    →    ego-browser 查网页','DeepSeek    →    中文摘要播报'],
['过于保守    用户说完仍在等','过于敏感    把回声当作新输入','强制监听    可能错过接话时机'],
['语音流      持续听说','工具流      缺少独立参数通道','当前做法   浏览器 ASR → Jev → Pi'],
['逐块注入    韵律上下文不足','实际表现    错读、吞字','当前做法    先压缩成一句短答'],
['何时停     本地 VAD 检测人声','做什么     Jev 判断语义','怎么读     专用 TTS 合成整句']]
notes=['SpiritDive   /   本地语音 + 外部模型服务','llama.cpp-omni   /   8B · Q4_K_M','约 300 ms   /   热连接下的路由判断','Pi Agent Harness   /   执行台','1 秒一块   /   提示词难以精确控制节奏','语义判断和实时打断需要不同的响应速度','speak_text   /   每块约 2 token、9 字节','备选方向   /   原生工具流模型或云端实时语音 + 本地 Pi']
@functools.lru_cache(None)
def font(n,b):return ImageFont.truetype('C:/Windows/Fonts/msyh'+('bd' if b else '')+'.ttc',n)
def txt(x,y,s,n,c='#eff6ff',b=False,a='lm',w=1140):
 while font(n,b).getlength(s)>w:n-=1
 d.text((x,y),s,font=font(n,b),fill=c,anchor=a)
def run(*args):sp.run(['ffmpeg','-loglevel','error','-y',*args],check=True)
for i,line in enumerate(lines):
 dur=float(sp.check_output(['ffprobe','-v','error','-show_entries','format=duration','-of','csv=p=0',f'{i}.mp3']))
 parts=re.findall('[^，。？、：]+[，。？、：]?',line)
 caps=[]
 for s in parts:
  if caps and len(caps[-1])+len(s)<=19:caps[-1]+=s
  else:caps.append(s)
 if len(caps[-1])<6:caps[-2:]=[''.join(caps[-2:])]
 frames=[]
 for j,s in enumerate(caps):
  im=Image.new('RGB',(1280,720),'#0c1628');d=ImageDraw.Draw(im)
  col='#69e2cb' if i not in (4,5,6) else '#ffb778'
  txt(66,54,'SpiritDive     /     '+(['阶段复盘','全双工语音','语义分流','任务执行','瓶颈  01','瓶颈  02','瓶颈  03','技术方向'][i]),24,col,True)
  txt(1210,54,f'0{i+1}   /   08',22,'#98acc7',False,'rm')
  txt(64,139,titles[i],54,b=True)
  for k,r in enumerate(rows[i]):
   y=264+k*83
   hot=k==min(len(rows[i])-1,j*len(rows[i])//len(caps))
   d.rounded_rectangle((66,y-30,75,y+30),4,col if hot else '#304664')
   txt(98,y,r,31,col if hot else '#d9e6fa',hot,w=555 if i<4 else 970)
  if i<4:
   pic=ui.crop([(10,0,1430,485),(20,70,660,478),(25,322,655,478),(672,70,1420,388)][i])
   pic.thumbnail((536,320));im.paste(pic,(674,340-pic.height//2))
   txt(942,530,'本地界面截图   /   pi_voice',18,'#92a9c6',False,'mm')
  elif i==4:
   for x in range(840,1190,6):
    import math
    h=int(6+48*abs(math.sin(x*.033)*math.cos(x*.19)))
    d.line((x,340-h,x,340+h),col,3)
   for x in range(840,1191,116):d.line((x,245,x,435),'#63809c',2)
   txt(1015,464,'1 s       1 s       1 s',22,col,False,'mm')
  elif i in (5,6,7):
   for k,r in enumerate([[],[],[],[],[],['语音   ━━━━━','工具   ┄┄┄┄┄'],['整句   ━━━━━','切块   ━ ━ ━ ━'],['VAD','Jev','TTS']][i]):
    txt(1020,270+k*78,r,34,col,True,'mm')
  txt(66,536,notes[i],23,'#a3b9d4',w=590 if i<4 else 1100)
  d.line((66,583,1214,583),'#324761',2)
  txt(640,645,s.rstrip('，。').replace('杰夫','Jev').replace('由派','由 Pi ').replace('深度求索','DeepSeek').replace('十六 G','16 GB'),36,b=True,a='mm')
  d.rectangle((0,714,int(1280*(i+(j+1)/len(caps))/8),719),col)
  name=f'f{i}{j}.png';im.save(name)
  frames.extend(["file '"+name+"'",f'duration {dur*len(s)/len(line)}'])
 open('frames.txt','w').write('\n'.join(frames+[frames[-2]]))
 run('-f','concat','-i','frames.txt','-i',f'{i}.mp3','-vf','fps=25,format=yuv420p','-c:v','libx264','-preset','veryfast','-crf','16','-c:a','aac','-t',str(dur),f'{i}.mp4')
open('all.txt','w').write(''.join(f"file '{i}.mp4'\n" for i in range(8)))
run('-f','concat','-i','all.txt','-c','copy','-movflags','+faststart','SpiritDive.mp4')

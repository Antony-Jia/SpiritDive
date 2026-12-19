import asyncio,edge_tts
lines="""比如说，帮我搜一下这张显卡。语音走两条路，一条交给本地模型，负责边听边说。
另一条由浏览器转成文字，交给杰夫判断，这是新任务、追问，还是纠错。热连接下，判断大约需要三百毫秒。
等待时，先放一句预录的垫话。需要查网页，就由派调用浏览器，再让深度求索把结果压成一句中文，读给你听。
流程跑通了，但插话还不自然。模型按秒处理声音，调得保守就不接话，太敏感又可能听着回声，自问自答。
第二个问题是，模型说话时，没有独立通道发出工具参数。外接路由能听懂你改了主意，却很难决定该在哪一刻停嘴。
第三，逐字念稿时，句子被切成小块，容易读错、漏字。把答案写短能缓解，但长句的语调还是不够自然。
下一版，我们可以让本地语音检测负责及时停嘴，杰夫继续判断意图，再用专门的语音合成器，完整读出答案。""".splitlines()
async def run(i,s):
 for _ in range(3):
  try:
   await edge_tts.Communicate(s,'zh-CN-YunxiNeural').save(str(i)+'.mp3')
   return
  except Exception as e: print(e)
async def main():await asyncio.gather(*(run(i,s) for i,s in enumerate(lines,1)))
asyncio.run(main())

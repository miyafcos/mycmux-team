import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpToLine, ChevronDown, ChevronUp, FileText, Info, LoaderCircle, X } from "lucide-react";
import type { ArchiveItem } from "../../lib/livebrief";
import { seatClock } from "../../lib/seatPresentation";
import { tidyToolOutput } from "../../lib/toolOutputTidy";
import type { TranscriptHistoryReader } from "../../stores/transcriptHistoryStore";
import { RecordedThumbnail } from "./AttachmentImages";
import { PASTE_END, visibleUserText } from "./archiveUserMessage";
import { explain } from "./archiveReasons";
import { archiveBodyBlocks } from "./archiveWindow";
import { askedQuestions, withLineBreaks, type QuestionAnswer } from "./conversationRows";
import { DashboardLinkedText, type DashboardLinkContext } from "./DashboardLinkedText";
import { DashboardGlyph, DashboardIconButton, DashboardStatusMark } from "./DashboardUi";
import { dashboardStrings } from "./dashboardStrings";
import { MarkdownBlock, MarkdownView } from "./MarkdownView";
import { parseMarkdown } from "./markdownModel";
import { ToolOutputNote, ToolOutputText } from "./ToolOutputText";
import type { ReplyBody } from "./useArchiveReplyBodies";

export function ArchiveEmpty({unavailable=false,reason,pending=false,dashboard=false,beforeFirstInstruction=false,action}:{
  action?:ReactNode;unavailable?:boolean;reason?:string;pending?:boolean;dashboard?:boolean;beforeFirstInstruction?:boolean;
}) {
  if (beforeFirstInstruction || (!pending && !unavailable)) {
    return <div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="empty" />;
  }
  if (pending) return <div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="loading" role="status" aria-busy="true">
    <span className="cmux-dashboard-chat-preparing"><LoaderCircle aria-hidden="true" /></span>
  </div>;
  return <div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="unavailable" role="status">
    {dashboard ? <><span>{reason ?? "会話を読み込めませんでした。もう一度お試しください。"}</span>{action}</>
      : <><div>{dashboardStrings.chatUnavailable}</div><DashboardGlyph icon={Info} label={`${dashboardStrings.telemetryUnavailable}${reason?` (${reason})`:""}`} /></>}
  </div>;
}
interface PictureActions {
  reader: TranscriptHistoryReader;
  openPicture: (id: string) => void;
}
function IllustratedMessage({ item, context, reader, openPicture, claude }: PictureActions & {
  item: ArchiveItem; context: DashboardLinkContext | null; claude: boolean;
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const sources = useMemo(() => item.images!.map(image => ({ image, reader, occurrenceId: item.occurrenceId })), [item, reader]);
  const hidden = new Set(sources.flatMap(({ image }, i) => failed.has(image.id) ? [] : [image.index ?? i]));
  const caption = claude ? visibleUserText(item, hidden) : item.text;
  return <>
    {caption && <div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={caption} context={context} /></div>}
    <div className="cmux-image-strip" aria-label="添付画像">
      {sources.map((source, index) => <div className="cmux-image-cell" key={source.image.id}>
        <RecordedThumbnail source={source} index={index} open={() => openPicture(source.image.id)}
          onFailure={() => setFailed(old => old.has(source.image.id) ? old : new Set(old).add(source.image.id))} />
      </div>)}
    </div>
  </>;
}

// Only the preview's blocks need comparison. New blocks mount directly.
// Include the link destination's context and the parsed list numbering.
const ReplyBlock = memo(MarkdownBlock, (before, after) => before.context === after.context
  && before.listStart === after.listStart && JSON.stringify(before.block) === JSON.stringify(after.block));

const ReplyMarkdown = memo(function ReplyMarkdown({ text, context }: { text: string; context: DashboardLinkContext | null }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className="cmux-dashboard-markdown">
    {blocks.map((block, index) => <ReplyBlock key={index} block={block} context={context} />)}
  </div>;
});

/** One record of the history panel, tool work included. */
export const ArchiveRow=memo(function ArchiveRow({reader,claude,openPicture,item,context,onBody,bodyDisabled,revealRequest}:PictureActions & {claude:boolean;item:ArchiveItem;context:DashboardLinkContext|null;onBody:(item:ArchiveItem)=>void;bodyDisabled:boolean;revealRequest:number}){
  const [toolOpen,setToolOpen]=useState(false);
  const appliedReveal=useRef(0);
  useEffect(()=>{if(revealRequest&&revealRequest!==appliedReveal.current&&!bodyDisabled){appliedReveal.current=revealRequest;setToolOpen(true);}},[revealRequest,bodyDisabled]);
  const role=item.kind==="user"?"私":item.kind==="assistant"?"エージェント":item.kind==="toolCall"?item.tool??"ツール":item.kind==="toolResult"?"ツール結果":item.kind==="question"?"記録された質問":item.kind==="boundary"?"会話の区切り":item.kind==="attachment"?"添付資料":"元の記録";
  const timestamp=item.timestamp===null?null:new Date(item.timestamp);
  const time=timestamp&&Number.isFinite(timestamp.getTime())?timestamp.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}):null;
  const more=item.bodyRef?<DashboardIconButton icon={FileText} label={item.kind==="source"||item.kind==="diagnostic"?"元の記録を表示":"本文の続きを表示"} disabled={bodyDisabled} onClick={()=>onBody(item)} />:null;
  if(item.kind==="toolCall"||item.kind==="toolResult")return <details className="cmux-dashboard-msg cmux-archive-tool" open={toolOpen} onToggle={(event)=>setToolOpen(event.currentTarget.open)}>
    <summary>{role}{item.target?<span className="cmux-dashboard-tool-target">{item.target}</span>:null}{time?<span className="cmux-dashboard-tool-time">{time}</span>:null}</summary>
    <div className="cmux-archive-tool-content"><div className="cmux-dashboard-msg-plain">{item.kind==="toolResult"?<ToolOutputText text={item.text} context={context}/>:<DashboardLinkedText text={item.text} context={context}/>}</div>{more}</div>
  </details>;
  return <div className={`cmux-dashboard-msg ${item.kind==="assistant"?"is-agent":item.kind==="user"?"is-user":"cmux-archive-evidence"}`}>
    <div className="cmux-dashboard-msg-who"><span>{role}</span>{time?<span>{time}</span>:null}</div>
    {item.target&&item.kind!=="question"?<div className="cmux-archive-target">{item.target}</div>:null}
    {item.kind === "assistant" ? <MarkdownView text={item.text} context={context} />
      : item.kind === "user" && item.images?.length ? <IllustratedMessage claude={claude} item={item} context={context} reader={reader} openPicture={openPicture} />
      : <div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={claude && item.kind === "user" ? visibleUserText(item) : withLineBreaks(item.text)} context={context} /></div>}
    {item.kind==="question"?<DashboardGlyph icon={Info} label="回答は端末で行います" />:null}
    {more}
  </div>;
});

function OwnMessage({ timestamp, children }: { timestamp: number | null; children: ReactNode }) {
  return <div className="cmux-own">
    {timestamp === null ? null : <time className="cmux-own-time" dateTime={new Date(timestamp).toISOString()}>{seatClock(timestamp, Date.now())}</time>}
    <div className="cmux-dashboard-msg is-user" role="group" aria-label={dashboardStrings.chatRoleUser}>{children}</div>
  </div>;
}

/** One record of a conversation: the person on the right, the AI across the page. */
export const ConversationRow = memo(function ConversationRow({ reader, claude, openPicture, item, context, onBody, bodyDisabled, reply, onRetry, answer }: PictureActions & {
  item: ArchiveItem;
  claude: boolean;
  context: DashboardLinkContext | null;
  onBody: (item: ArchiveItem) => void;
  bodyDisabled: boolean;
  reply?: ReplyBody;
  onRetry?: (item: ArchiveItem) => void;
  /** What the person answered to a question. */
  answer?: QuestionAnswer | null;
}) {
  const more = item.bodyRef && (!reply || reply.status === "failed" || reply.status === "limited")
    ? <button type="button" className="cmux-conversation-more" disabled={bodyDisabled} onClick={() => onBody(item)}>{dashboardStrings.readWholeMessage}</button> : null;
  if (item.kind === "attachment") return <OwnMessage timestamp={item.timestamp}>
    <div className="cmux-dashboard-msg-plain">{item.text || "添付画像"}</div>
  </OwnMessage>;
  if (item.kind === "user") return <OwnMessage timestamp={item.timestamp}>
    {item.images?.length ? <IllustratedMessage claude={claude} item={item} context={context} reader={reader} openPicture={openPicture} />
      : !item.text.trim() && item.codexImageCount ? <div className="cmux-dashboard-msg-plain">添付画像（{item.codexImageCount}枚）</div>
      : <div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={claude ? visibleUserText(item) : item.text} context={context} /></div>}
    {more}
  </OwnMessage>;
  if (item.kind === "assistant") return <div className="cmux-dashboard-msg is-agent" role="group" aria-label={dashboardStrings.chatRoleAgent}>
    {reply ? <ReplyMarkdown text={reply.status === "ready" ? reply.text : item.text} context={context} /> : <MarkdownView text={item.text} context={context} />}
    {reply?.status === "loading" ? <span role="status">{dashboardStrings.readingRest}</span> : null}
    {reply?.status === "failed" ? <span role="status">{dashboardStrings.restUnreadable}
      <button type="button" className="cmux-conversation-more" disabled={bodyDisabled || !onRetry} onClick={() => onRetry?.(item)}>{dashboardStrings.readRestAgain}</button>
    </span> : null}
    {more}
  </div>;
  if (item.kind === "question") return <>
    <div className="cmux-dashboard-msg is-agent cmux-asked" role="group" aria-label={dashboardStrings.liveBriefQuestionLabel}>
      {askedQuestions(item.text).map(({ question, options }, index) => <div key={index}>
        <div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={question} context={context} /></div>
        {options.length ? <ol>{options.map((option, at) => <li key={at}>{option}</li>)}</ol> : null}
      </div>)}
      {more}
    </div>
    {answer ? <OwnMessage timestamp={answer.timestamp}>
      <div className="cmux-dashboard-msg-plain">{answer.text}</div>
    </OwnMessage> : null}
  </>;
  return <div className="cmux-conversation-mark" data-boundary=""><span>{item.text}</span></div>;
});

export function ArchiveBody({reader,claude,item,onClose}:{reader:TranscriptHistoryReader;claude:boolean;item:ArchiveItem;onClose:()=>void}) {
  const [chunk,setChunk]=useState<{text:string;cursor:string|null;sourceText:boolean}|null>(null);
  const [back,setBack]=useState<(string|null)[]>([]);
  const [position,setPosition]=useState<string|null>(null);
  const [error,setError]=useState<string|null>(null);
  const [loading,setLoading]=useState(false);
  useEffect(()=>{
    let disposed=false;const abort=new AbortController();setLoading(true);setError(null);
    void reader.readBody(item,position,abort.signal).then((p)=>{if(!disposed)setChunk(p);}).catch((e)=>{if(!disposed)setError(explain(String(e).replace(/^Error: /,"")));}).finally(()=>{if(!disposed)setLoading(false);});
    return ()=>{disposed=true;abort.abort();};
  },[reader,item,position]);
  const output = useMemo(() => {
    if (chunk && item.kind === "toolResult" && !chunk.sourceText) return tidyToolOutput(chunk.text);
    let text = item.kind === "question" ? withLineBreaks(chunk?.text ?? "") : chunk?.text ?? "";
    if (claude && chunk && item.kind === "user" && !chunk.sourceText) {
      if (position === null) {
        const hidden = new Set(item.images?.map((image, i) => image.index ?? i));
        text = visibleUserText({ ...item, text, bodyRef: chunk.cursor }, hidden);
      } else if (item.wrappedPaste && !chunk.cursor) {
        text = text.replace(PASTE_END, "");
      }
    }
    return { text, lossy: false };
  }, [chunk, item, position, claude]);
  const speech = !chunk?.sourceText && (item.kind === "user" || item.kind === "assistant");
  return <section className="cmux-archive-body" data-speech={speech || undefined} aria-label="会話の本文"><div className="cmux-archive-actions">
    <DashboardGlyph icon={Info} label={chunk?.sourceText?"元の記録（読み取り専用）":"本文（読み取り専用）"} />
    <DashboardIconButton icon={ArrowUpToLine} label="本文の最初へ" disabled={loading||position===null} onClick={()=>{setPosition(null);setBack([]);}} />
    <DashboardIconButton icon={ChevronUp} label="前へ" disabled={loading||!back.length} onClick={()=>{setPosition(back[back.length-1]);setBack((b)=>b.slice(0,-1));}} />
    <DashboardIconButton icon={ChevronDown} label="続きへ" disabled={loading||!chunk?.cursor} onClick={()=>{setBack((b)=>[...b,position].slice(-4));setPosition(chunk!.cursor);}} />
    <DashboardIconButton icon={X} label="本文を閉じる" onClick={onClose} />
  </div>{error?<div role="status"><DashboardStatusMark state="error" label={error} /></div>:null}{!loading&&output.lossy?<ToolOutputNote/>:null}<pre tabIndex={0}>{loading?<DashboardStatusMark state="running" label="本文を読み取っています" />:archiveBodyBlocks(output.text).map((text,index)=><span key={index} data-archive-body-block="true">{text}</span>)}</pre></section>;
}

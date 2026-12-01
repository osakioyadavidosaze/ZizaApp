"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Mic, MicOff, Phone, PhoneOff, PictureInPicture2, ScreenShare, Video, VideoOff, X } from "lucide-react";
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";

type CallMode = "audio" | "video";
type CallStatus = "idle" | "ringing" | "calling" | "connected";
type Signal = {
  kind: "invite" | "accept" | "decline" | "offer" | "answer" | "ice" | "end";
  call_id: string;
  from_user_id: string;
  to_user_id: string;
  mode?: CallMode;
  from_name?: string;
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
};

function isSignal(value: unknown): value is Signal {
  if (typeof value !== "object" || value === null) return false;
  const signal = value as Record<string, unknown>;
  return typeof signal.kind === "string"
    && ["invite", "accept", "decline", "offer", "answer", "ice", "end"].includes(signal.kind)
    && typeof signal.call_id === "string"
    && typeof signal.from_user_id === "string"
    && typeof signal.to_user_id === "string";
}

async function sendCallNotification(
  supabase: SupabaseClient<Database>,
  conversationId: string,
  fromUserId: string,
  fromName: string,
  recipientIds: string[],
  callId: string,
  mode: CallMode,
) {
  const channel = supabase.channel(`ziza:call-notifications:${conversationId}`, {
    config: { private: true, broadcast: { self: false } },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error("Call notification authorization timed out.")), 8000);
      channel.subscribe((status) => {
        if (status === "SUBSCRIBED") {
          window.clearTimeout(timeout);
          resolve();
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          window.clearTimeout(timeout);
          reject(new Error("Call notification authorization failed. Apply supabase/push_notifications.sql."));
        }
      });
    });
    for (const toUserId of recipientIds) {
      const result = await channel.send({
        type: "broadcast",
        event: "invite",
        payload: {
          kind: "invite",
          conversation_id: conversationId,
          call_id: callId,
          from_user_id: fromUserId,
          from_name: fromName,
          to_user_id: toUserId,
          mode,
        },
      });
      if (result !== "ok") throw new Error("Call notification could not be delivered.");
    }
  } finally {
    await supabase.removeChannel(channel);
  }
}

function MediaTile({ stream, label, muted = false, audioOnly = false }: { stream: MediaStream; label: string; muted?: boolean; audioOnly?: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream;
    if (audioOnly && audioRef.current) audioRef.current.srcObject = stream;
  }, [audioOnly, stream]);
  return (
    <div className={`call-media-tile ${audioOnly ? "audio-only" : ""}`}>
      {!audioOnly && <video ref={videoRef} autoPlay playsInline muted={muted} />}
      <audio ref={audioRef} autoPlay playsInline muted={muted} />
      {audioOnly && <span className="call-audio-avatar"><Phone size={24} /></span>}
      <span>{label}</span>
    </div>
  );
}

export function CallControls({
  supabase,
  conversationId,
  currentUserId,
  displayName,
  onError,
}: {
  supabase: SupabaseClient<Database>;
  conversationId: string;
  currentUserId: string;
  displayName: string;
  onError: (message: string) => void;
}) {
  const [status, setStatus] = useState<CallStatus>("idle");
  const [mode, setMode] = useState<CallMode>("audio");
  const [callerName, setCallerName] = useState("A conversation member");
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [muted, setMuted] = useState(false);
  const [cameraOn, setCameraOn] = useState(true);
  const [sharingScreen, setSharingScreen] = useState(false);
  const [channelReady, setChannelReady] = useState(false);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const statusRef = useRef<CallStatus>("idle");
  const callIdRef = useRef("");
  const modeRef = useRef<CallMode>("audio");
  const localStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const peersRef = useRef(new Map<string, RTCPeerConnection>());
  const candidatesRef = useRef(new Map<string, RTCIceCandidateInit[]>());
  const initiatedRef = useRef(false);
  const callStartedAtRef = useRef<number | null>(null);
  const remoteIdsRef = useRef(new Set<string>());
  const signalHandlerRef = useRef<(value: unknown) => void>(() => undefined);

  const changeStatus = useCallback((next: CallStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const sendSignal = useCallback((signal: Omit<Signal, "from_user_id">) => {
    const channel = channelRef.current;
    if (!channel) return;
    void channel.send({
      type: "broadcast",
      event: "signal",
      payload: { ...signal, from_user_id: currentUserId },
    }).then((result) => {
      if (result !== "ok") onError("Call signaling could not be delivered.");
    });
  }, [currentUserId, onError]);

  const closePeer = useCallback((peerId: string) => {
    const peer = peersRef.current.get(peerId);
    if (peer) {
      peer.ontrack = null;
      peer.onicecandidate = null;
      peer.onconnectionstatechange = null;
      peer.close();
      peersRef.current.delete(peerId);
    }
    candidatesRef.current.delete(peerId);
    remoteIdsRef.current.delete(peerId);
    setRemoteStreams((current) => {
      const next = { ...current };
      delete next[peerId];
      return next;
    });
  }, []);

  const createPeer = useCallback((peerId: string) => {
    const existing = peersRef.current.get(peerId);
    if (existing) return existing;
    const peer = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });
    peersRef.current.set(peerId, peer);
    remoteIdsRef.current.add(peerId);
    localStreamRef.current?.getTracks().forEach((track) => peer.addTrack(track, localStreamRef.current!));
    peer.onicecandidate = (event) => {
      if (event.candidate && callIdRef.current) {
        sendSignal({
          kind: "ice",
          call_id: callIdRef.current,
          to_user_id: peerId,
          candidate: event.candidate.toJSON(),
        });
      }
    };
    peer.ontrack = (event) => {
      const stream = event.streams[0];
      if (stream) setRemoteStreams((current) => ({ ...current, [peerId]: stream }));
    };
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === "connected") changeStatus("connected");
      if (peer.connectionState === "failed" || peer.connectionState === "closed") closePeer(peerId);
    };
    return peer;
  }, [changeStatus, closePeer, sendSignal]);

  const [cameraBlocked, setCameraBlocked] = useState(false);
  const [audioOnlyFallback, setAudioOnlyFallback] = useState(false);

  const getLocalStream = useCallback(async (nextMode: CallMode) => {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone and camera access is not available in this app.");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: nextMode === "video" });
      localStreamRef.current = stream;
      modeRef.current = nextMode;
      setCameraOn(nextMode === "video");
      setCameraBlocked(false);
      setAudioOnlyFallback(false);
      setMode(nextMode);
      setMuted(false);
      return stream;
    } catch (caught) {
      const error = caught as Error;
      if (nextMode === "video" && error.name === "NotFoundError") {
        setCameraBlocked(true);
        setAudioOnlyFallback(true);
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          localStreamRef.current = stream;
          modeRef.current = "audio";
          setCameraOn(false);
          setMode("audio");
          setMuted(false);
          return stream;
        } catch (audioError) {
          throw audioError as Error;
        }
      }
      if (error.name === "NotAllowedError") {
        onError("Microphone or camera access was blocked. Please allow permissions in your browser/device settings and try again.");
      } else if (error.name === "NotFoundError") {
        onError("No camera or microphone found on this device.");
      } else {
        onError(error.message);
      }
      throw error;
    }
  }, [onError]);

  const finishCall = useCallback(async (notifyPeers: boolean, writeHistory: boolean) => {
    const callId = callIdRef.current;
    if (notifyPeers && callId) {
      sendSignal({ kind: "end", call_id: callId, to_user_id: "*" });
    }
    const elapsed = callStartedAtRef.current ? Math.max(0, Math.floor((Date.now() - callStartedAtRef.current) / 1000)) : 0;
    if (writeHistory && initiatedRef.current && callId) {
      const minutes = Math.floor(elapsed / 60);
      const seconds = elapsed % 60;
      const title = modeRef.current === "video" ? "Video call" : "Voice call";
      const body = elapsed ? `${title} · ${minutes}:${String(seconds).padStart(2, "0")}` : `Missed ${title.toLowerCase()}`;
      const { error: insertError } = await supabase.from("messages").insert({
        conversation_id: conversationId,
        sender_id: currentUserId,
        type: "call",
        body,
        media_path: null,
        media_bucket: "chat-media",
        vault_file_id: null,
      });
      if (insertError) onError(`Call ended, but its history could not be saved: ${insertError.message}`);
    }
    peersRef.current.forEach((peer) => peer.close());
    peersRef.current.clear();
    candidatesRef.current.clear();
    remoteIdsRef.current.clear();
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    screenStreamRef.current?.getTracks().forEach((track) => track.stop());
    peersRef.current.forEach((peer) => {
      peer.ontrack = null;
      peer.onicecandidate = null;
      peer.onconnectionstatechange = null;
    });
    localStreamRef.current = null;
    screenStreamRef.current = null;
    callIdRef.current = "";
    callStartedAtRef.current = null;
    initiatedRef.current = false;
    setRemoteStreams({});
    setMuted(false);
    setCameraOn(true);
    setSharingScreen(false);
    changeStatus("idle");
  }, [changeStatus, conversationId, currentUserId, onError, sendSignal, supabase]);

  const handleSignal = useCallback(async (value: unknown) => {
    if (!isSignal(value) || value.from_user_id === currentUserId) return;
    const signal = value;
    if (signal.to_user_id !== "*" && signal.to_user_id !== "all" && signal.to_user_id !== currentUserId) return;
    if (signal.kind === "invite") {
      if (statusRef.current !== "idle" || !signal.mode || (signal.to_user_id === "all" && !signal.call_id)) return;
      callIdRef.current = signal.call_id;
      modeRef.current = signal.mode;
      initiatedRef.current = false;
      setMode(signal.mode);
      setCallerName(signal.from_name ?? "A conversation member");
      changeStatus("ringing");
      return;
    }
    if (signal.call_id !== callIdRef.current) return;
    if (signal.kind === "accept" && initiatedRef.current) {
      try {
        const peer = createPeer(signal.from_user_id);
        const offer = await peer.createOffer();
        await peer.setLocalDescription(offer);
        sendSignal({
          kind: "offer",
          call_id: signal.call_id,
          to_user_id: signal.from_user_id,
          description: peer.localDescription ?? offer,
        });
      } catch (caught) {
        onError(caught instanceof Error ? caught.message : "Could not start the peer connection.");
      }
      return;
    }
    if (signal.kind === "decline") {
      if (initiatedRef.current) await finishCall(false, true);
      return;
    }
    if (signal.kind === "end") {
      await finishCall(false, initiatedRef.current);
      return;
    }
    if (signal.kind === "offer" && signal.description) {
      try {
        const peer = createPeer(signal.from_user_id);
        await peer.setRemoteDescription(signal.description);
        const queued = candidatesRef.current.get(signal.from_user_id) ?? [];
        for (const candidate of queued) await peer.addIceCandidate(candidate);
        candidatesRef.current.delete(signal.from_user_id);
        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);
        sendSignal({
          kind: "answer",
          call_id: signal.call_id,
          to_user_id: signal.from_user_id,
          description: peer.localDescription ?? answer,
        });
      } catch (caught) {
        onError(caught instanceof Error ? caught.message : "Could not answer the call.");
        await finishCall(true, false);
      }
      return;
    }
    if (signal.kind === "answer" && signal.description) {
      const peer = peersRef.current.get(signal.from_user_id);
      if (peer) {
        await peer.setRemoteDescription(signal.description);
        const queued = candidatesRef.current.get(signal.from_user_id) ?? [];
        for (const candidate of queued) await peer.addIceCandidate(candidate);
        candidatesRef.current.delete(signal.from_user_id);
      }
      return;
    }
    if (signal.kind === "ice" && signal.candidate) {
      const peer = peersRef.current.get(signal.from_user_id);
      if (peer?.remoteDescription) await peer.addIceCandidate(signal.candidate);
      else {
        const queued = candidatesRef.current.get(signal.from_user_id) ?? [];
        queued.push(signal.candidate);
        candidatesRef.current.set(signal.from_user_id, queued);
      }
    }
  }, [changeStatus, createPeer, currentUserId, finishCall, onError, sendSignal]);

  signalHandlerRef.current = (value) => { void handleSignal(value); };

  useEffect(() => {
    let retries = 0;
    const maxRetries = 2;

    const attempt = () => {
      const channel = supabase.channel(`ziza:call:${conversationId}`, {
        config: { broadcast: { self: false }, presence: { key: currentUserId } },
      });
      channelRef.current = channel;
      channel
        .on("broadcast", { event: "signal" }, ({ payload }) => signalHandlerRef.current(payload))
        .subscribe((nextStatus) => {
          if (nextStatus === "SUBSCRIBED") {
            retries = 0;
            setChannelReady(true);
            return;
          }
          if (nextStatus === "CHANNEL_ERROR" || nextStatus === "TIMED_OUT") {
            setChannelReady(false);
            if (retries < maxRetries) {
              retries += 1;
              setTimeout(attempt, 1500);
              return;
            }
            onError("Call signaling is unavailable. Check your Supabase Realtime configuration.");
          }
        });
    };

    attempt();

    return () => {
      if (callIdRef.current) sendSignal({ kind: "end", call_id: callIdRef.current, to_user_id: "*" });
      const peers = peersRef.current;
      peers.forEach((peer) => {
        peer.ontrack = null;
        peer.onicecandidate = null;
        peer.onconnectionstatechange = null;
        peer.close();
      });
      peers.clear();
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      screenStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
      screenStreamRef.current = null;
      if (channelRef.current) {
        void supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }
    };
  }, [conversationId, currentUserId, onError, sendSignal, supabase]);

  async function startCall(nextMode: CallMode) {
    if (!channelReady || statusRef.current !== "idle") return;
    try {
      await getLocalStream(nextMode);
      const { data: members, error: membersError } = await supabase
        .from("conversation_members")
        .select("user_id")
        .eq("conversation_id", conversationId)
        .neq("user_id", currentUserId);
      if (membersError) throw membersError;
      if (!members?.length) throw new Error("This conversation has no other members to call.");
      callIdRef.current = crypto.randomUUID();
      callStartedAtRef.current = Date.now();
      initiatedRef.current = true;
      changeStatus("calling");
      for (const member of members) {
        sendSignal({
          kind: "invite",
          call_id: callIdRef.current,
          to_user_id: member.user_id,
          mode: nextMode,
          from_name: displayName,
        });
      }
      void sendCallNotification(
        supabase,
        conversationId,
        currentUserId,
        displayName,
        members.map((member) => member.user_id),
        callIdRef.current,
        nextMode,
      ).catch((caught: unknown) => {
        onError(caught instanceof Error ? caught.message : "Could not send call notification.");
      });
      void supabase.functions.invoke("send-push", {
        body: { kind: "call", conversation_id: conversationId, call_id: callIdRef.current },
      }).then(({ error: notificationError }) => {
        if (notificationError) onError(`Call started, but push delivery failed: ${notificationError.message}`);
      }).catch((caught: unknown) => {
        onError(`Call started, but push delivery failed: ${caught instanceof Error ? caught.message : "Unknown notification error."}`);
      });
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : "Could not start the call.");
      await finishCall(false, false);
    }
  }

  async function acceptCall() {
    if (statusRef.current !== "ringing" || !callIdRef.current) return;
    try {
      await getLocalStream(modeRef.current);
      callStartedAtRef.current = Date.now();
      changeStatus("calling");
      const callerId = remoteIdsRef.current.values().next().value as string | undefined;
      sendSignal({
        kind: "accept",
        call_id: callIdRef.current,
        to_user_id: callerId ?? "*",
      });
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : "Could not accept the call.");
      await finishCall(true, false);
    }
  }

  function declineCall() {
    if (!callIdRef.current) return;
    sendSignal({ kind: "decline", call_id: callIdRef.current, to_user_id: "*" });
    void finishCall(false, false);
  }

  function toggleMute() {
    const next = !muted;
    localStreamRef.current?.getAudioTracks().forEach((track) => { track.enabled = !next; });
    setMuted(next);
  }

  function toggleCamera() {
    const next = !cameraOn;
    localStreamRef.current?.getVideoTracks().forEach((track) => { track.enabled = next; });
    setCameraOn(next);
  }

  async function toggleScreenShare() {
    if (sharingScreen) {
      const cameraTrack = localStreamRef.current?.getVideoTracks()[0] ?? null;
      for (const peer of peersRef.current.values()) {
        const sender = peer.getSenders().find((item) => item.track?.kind === "video");
        if (sender && cameraTrack) await sender.replaceTrack(cameraTrack);
      }
      screenStreamRef.current?.getTracks().forEach((track) => track.stop());
      screenStreamRef.current = null;
      setSharingScreen(false);
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      onError("Screen sharing is not supported on this device.");
      return;
    }
    if (!localStreamRef.current?.getVideoTracks().length) {
      onError("Start a video call before sharing your screen.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const track = stream.getVideoTracks()[0];
      screenStreamRef.current = stream;
      for (const peer of peersRef.current.values()) {
        const sender = peer.getSenders().find((item) => item.track?.kind === "video");
        if (sender) await sender.replaceTrack(track);
      }
      track.onended = () => { void toggleScreenShare(); };
      setSharingScreen(true);
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : "Screen sharing was cancelled.");
    }
  }

  async function openPictureInPicture() {
    const video = document.querySelector<HTMLVideoElement>(".call-media-tile video:not([muted])");
    if (!video?.requestPictureInPicture) {
      onError("Picture-in-picture is not supported by this browser.");
      return;
    }
    try {
      await video.requestPictureInPicture();
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : "Could not open picture-in-picture.");
    }
  }

  return (
    <>
      <button className="icon-button" title="Start voice call" disabled={!channelReady || status !== "idle"} onClick={() => void startCall("audio")}><Phone size={16} /></button>
      <button className="icon-button" title="Start video call" disabled={!channelReady || status !== "idle"} onClick={() => void startCall("video")}><Video size={16} /></button>
      {status !== "idle" && (
        <div className="call-overlay" role="dialog" aria-modal="true" aria-label="Voice and video call">
          <section className="call-card">
            <header className="call-card-head">
              <div><span className="auth-kicker">{status === "ringing" ? "INCOMING CALL" : status === "connected" ? "CONNECTED" : "CALLING"}</span><h2>{status === "ringing" ? callerName : audioOnlyFallback ? "Voice call (no camera found)" : mode === "video" ? "Video call" : "Voice call"}</h2>{cameraBlocked && <span className="call-note" style={{ marginTop: 4, fontSize: 10, color: "#fb7185" }}>No camera found — running audio-only</span>}</div>
              <button className="icon-button" type="button" aria-label="Close call panel" onClick={() => void finishCall(true, initiatedRef.current)}><X size={17} /></button>
            </header>
            <div className="call-media-grid">
              {status !== "ringing" && localStreamRef.current && mode === "video" && <MediaTile stream={localStreamRef.current} label="You" muted />}
              {Object.entries(remoteStreams).map(([peerId, stream]) => <MediaTile key={peerId} stream={stream} label={peerId === callerName ? callerName : "Participant"} audioOnly={!stream.getVideoTracks().length} />)}
              {status === "ringing" && <div className="call-ringing"><Phone size={25} /><span>{callerName} is calling you</span></div>}
              {status === "calling" && !Object.keys(remoteStreams).length && <div className="call-ringing"><span className="button-spinner" /><span>Waiting for participants…</span></div>}
            </div>
            <div className="call-actions">
              {status === "ringing" ? (
                <>
                  <button className="secondary-button call-decline" type="button" onClick={declineCall}><PhoneOff size={16} /> Decline</button>
                  <button className="primary-button call-accept" type="button" onClick={() => void acceptCall()}><Phone size={16} /> Accept</button>
                </>
              ) : (
                <>
                  <button className={`secondary-button ${muted ? "call-active" : ""}`} type="button" onClick={toggleMute}>{muted ? <MicOff size={16} /> : <Mic size={16} />}{muted ? "Unmute" : "Mute"}</button>
                  {mode === "video" && <button className="secondary-button" type="button" onClick={toggleCamera}>{cameraOn ? <Video size={16} /> : <VideoOff size={16} />}{cameraOn ? "Camera off" : "Camera on"}</button>}
                  {mode === "video" && <button className={`secondary-button ${sharingScreen ? "call-active" : ""}`} type="button" onClick={() => void toggleScreenShare()}><ScreenShare size={16} />{sharingScreen ? "Stop sharing" : "Share screen"}</button>}
                  {mode === "video" && <button className="secondary-button" type="button" onClick={() => void openPictureInPicture()}><PictureInPicture2 size={16} /> Picture-in-picture</button>}
                  <button className="call-hangup" type="button" aria-label="End call" onClick={() => void finishCall(true, initiatedRef.current)}><PhoneOff size={17} /></button>
                </>
              )}
            </div>
            <p className="call-note">Peer-to-peer media. Call quality and connectivity depend on both networks.</p>
          </section>
        </div>
      )}
    </>
  );
}

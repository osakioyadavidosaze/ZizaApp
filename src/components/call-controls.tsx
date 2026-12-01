"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Mic, MicOff, Phone, PhoneOff, PictureInPicture2, ScreenShare, Video, VideoOff, X } from "lucide-react";
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { consumeIncomingCallHandoff, type IncomingCallHandoff } from "@/lib/call-handoff";

type CallMode = "audio" | "video";
type CallStatus = "idle" | "ringing" | "calling" | "connected";
type CallConnectionStatus = "connecting" | "connected" | "reconnecting";
type Signal = {
  kind: "invite" | "ready" | "accept" | "decline" | "offer" | "answer" | "ice" | "end";
  call_id: string;
  from_user_id: string;
  to_user_id: string;
  mode?: CallMode;
  from_name?: string;
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
};

function isIceServer(value: unknown): value is RTCIceServer {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const server = value as Record<string, unknown>;
  const urls = server.urls;
  return (typeof urls === "string" || (Array.isArray(urls) && urls.every((url) => typeof url === "string")))
    && (server.username === undefined || typeof server.username === "string")
    && (server.credential === undefined || typeof server.credential === "string");
}

function isIceServerResponse(value: unknown): value is { iceServers: RTCIceServer[] } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const iceServers = (value as Record<string, unknown>).iceServers;
  return Array.isArray(iceServers) && iceServers.length > 0 && iceServers.every(isIceServer);
}

async function getIceServers(
  supabase: SupabaseClient<Database>,
  onError: (message: string) => void,
): Promise<RTCIceServer[]> {
  const iceServers: RTCIceServer[] = [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  ];
  const turnUrls = (process.env.NEXT_PUBLIC_TURN_URL ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  const username = process.env.NEXT_PUBLIC_TURN_USERNAME;
  const credential = process.env.NEXT_PUBLIC_TURN_CREDENTIAL;

  if (turnUrls.length) {
    iceServers.push({
      urls: turnUrls,
      ...(username && credential ? { username, credential } : {}),
    });
  }
  iceServers.push({ urls: ["turn:openrelay.metered.ca:80", "turn:openrelay.metered.ca:443"] });

  let data: unknown;
  let error: Error | null;
  try {
    const result = await supabase.functions.invoke("get-turn-credentials");
    data = result.data;
    error = result.error;
  } catch (caught) {
    console.warn("Could not retrieve Cloudflare TURN credentials.", caught);
    onError("Cloudflare TURN credentials are unavailable; trying the configured ICE fallback.");
    return iceServers;
  }
  if (error) {
    console.warn("Could not retrieve Cloudflare TURN credentials.", error);
    onError("Cloudflare TURN credentials are unavailable; trying the configured ICE fallback.");
    return iceServers;
  }
  if (!isIceServerResponse(data)) {
    console.warn("The TURN credentials function returned an invalid ICE server list.");
    onError("Cloudflare TURN credentials are unavailable; trying the configured ICE fallback.");
    return iceServers;
  }

  iceServers.push(...data.iceServers);
  return iceServers;
}

function isSignal(value: unknown): value is Signal {
  if (typeof value !== "object" || value === null) return false;
  const signal = value as Record<string, unknown>;
  return typeof signal.kind === "string"
    && ["invite", "ready", "accept", "decline", "offer", "answer", "ice", "end"].includes(signal.kind)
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
    config: { broadcast: { self: false } },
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
          reject(new Error("Call notification channel is unavailable."));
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

function MediaTile({ stream, label, audioOnly = false, remote = false }: {
  stream: MediaStream;
  label: string;
  audioOnly?: boolean;
  remote?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.srcObject = stream;
      void videoRef.current.play().catch(() => {});
    }
  }, [stream]);
  return (
    <div className={`call-media-tile ${audioOnly ? "audio-only" : ""}`}>
      {!audioOnly && <video className={remote ? "call-remote-video" : undefined} ref={videoRef} autoPlay playsInline muted />}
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
  const [connectionStatus, setConnectionStatus] = useState<CallConnectionStatus>("connecting");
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
  const remoteStreamsRef = useRef(new Map<string, MediaStream>());
  const remoteAudioRef = useRef<HTMLAudioElement>(null);
  const remoteAudioStreamRef = useRef<MediaStream | null>(null);
  const peersRef = useRef(new Map<string, RTCPeerConnection>());
  const peerCreationsRef = useRef(new Map<string, Promise<RTCPeerConnection>>());
  const peerCreationVersionRef = useRef(0);
  const candidatesRef = useRef(new Map<string, RTCIceCandidateInit[]>());
  const readyPeersRef = useRef(new Set<string>());
  const pendingAcceptsRef = useRef(new Map<string, Signal>());
  const pendingCallHandoffRef = useRef<IncomingCallHandoff | null>(null);
  const initiatedRef = useRef(false);
  const callStartedAtRef = useRef<number | null>(null);
  const remoteIdsRef = useRef(new Set<string>());
  const signalHandlerRef = useRef<(value: unknown) => void>(() => undefined);

  const changeStatus = useCallback((next: CallStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const updateConnectionStatus = useCallback(() => {
    const peers = [...peersRef.current.values()];
    const connected = peers.some((peer) => peer.connectionState === "connected"
      || peer.iceConnectionState === "connected"
      || peer.iceConnectionState === "completed");
    const reconnecting = peers.some((peer) => peer.connectionState === "disconnected"
      || peer.connectionState === "failed"
      || peer.iceConnectionState === "disconnected"
      || peer.iceConnectionState === "failed");
    setConnectionStatus(connected ? "connected" : reconnecting ? "reconnecting" : "connecting");
  }, []);

  const resumeRemotePlayback = useCallback(() => {
    if (remoteAudioRef.current) void remoteAudioRef.current.play().catch(() => {});
    document.querySelectorAll<HTMLVideoElement>(".call-remote-video")
      .forEach((video) => { void video.play().catch(() => {}); });
  }, []);

  const sendSignal = useCallback(async (signal: Omit<Signal, "from_user_id">) => {
    const channel = channelRef.current;
    if (!channel) return false;
    try {
      const result = await channel.send({
        type: "broadcast",
        event: "signal",
        payload: { ...signal, from_user_id: currentUserId },
      });
      if (result === "ok") return true;
      onError("Call signaling could not be delivered.");
      return false;
    } catch (caught: unknown) {
      onError(caught instanceof Error ? caught.message : "Call signaling could not be delivered.");
      return false;
    }
  }, [currentUserId, onError]);

  const closePeer = useCallback((peerId: string) => {
    const peer = peersRef.current.get(peerId);
    if (peer) {
      peer.ontrack = null;
      peer.onicecandidate = null;
      peer.oniceconnectionstatechange = null;
      peer.onconnectionstatechange = null;
      peer.close();
      peersRef.current.delete(peerId);
    }
    candidatesRef.current.delete(peerId);
    remoteIdsRef.current.delete(peerId);
    remoteStreamsRef.current.delete(peerId);
    setRemoteStreams(Object.fromEntries(remoteStreamsRef.current));
    updateConnectionStatus();
  }, [updateConnectionStatus]);

  const closeAllPeers = useCallback(() => {
    peerCreationVersionRef.current += 1;
    peerCreationsRef.current.clear();
    const peers = peersRef.current;
    peers.forEach((peer) => {
      peer.ontrack = null;
      peer.onicecandidate = null;
      peer.oniceconnectionstatechange = null;
      peer.onconnectionstatechange = null;
      peer.close();
    });
    peers.clear();
  }, []);

  const detachRemoteAudio = useCallback(() => {
    remoteAudioStreamRef.current = null;
    if (remoteAudioRef.current) remoteAudioRef.current.srcObject = null;
  }, []);

  const createPeer = useCallback((peerId: string): Promise<RTCPeerConnection> => {
    const existing = peersRef.current.get(peerId);
    if (existing) return Promise.resolve(existing);
    const pending = peerCreationsRef.current.get(peerId);
    if (pending) return pending;

    const creationVersion = peerCreationVersionRef.current;
    const creation = (async () => {
      const iceServers = await getIceServers(supabase, onError);
      if (creationVersion !== peerCreationVersionRef.current || !callIdRef.current) {
        throw new Error("Call ended before the peer connection was ready.");
      }
      const peer = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 10 });
      peersRef.current.set(peerId, peer);
      remoteIdsRef.current.add(peerId);
      const localStream = localStreamRef.current;
      localStream?.getTracks().forEach((track) => peer.addTrack(track, localStream));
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
        if (event.track.kind === "audio") {
          const audioStream = remoteAudioStreamRef.current ?? new MediaStream();
          if (!audioStream.getTracks().some((track) => track.id === event.track.id)) {
            audioStream.addTrack(event.track);
          }
          remoteAudioStreamRef.current = audioStream;
          if (remoteAudioRef.current) {
            remoteAudioRef.current.srcObject = audioStream;
            void remoteAudioRef.current.play().catch(() => {});
          }
        }
        const existingStream = remoteStreamsRef.current.get(peerId);
        const stream = event.streams[0] ?? existingStream ?? new MediaStream();
        if (!event.streams[0] && !stream.getTracks().some((track) => track.id === event.track.id)) {
          stream.addTrack(event.track);
        }
        remoteStreamsRef.current.set(peerId, stream);
        setRemoteStreams(Object.fromEntries(remoteStreamsRef.current));
        resumeRemotePlayback();
      };
      peer.oniceconnectionstatechange = updateConnectionStatus;
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === "connected") changeStatus("connected");
        updateConnectionStatus();
        if (peer.connectionState === "closed") closePeer(peerId);
      };
      updateConnectionStatus();
      return peer;
    })();
    peerCreationsRef.current.set(peerId, creation);
    void creation.then(
      () => {
        if (peerCreationsRef.current.get(peerId) === creation) peerCreationsRef.current.delete(peerId);
      },
      () => {
        if (peerCreationsRef.current.get(peerId) === creation) peerCreationsRef.current.delete(peerId);
      },
    );
    return creation;
  }, [changeStatus, closePeer, onError, resumeRemotePlayback, sendSignal, supabase, updateConnectionStatus]);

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
    closeAllPeers();
    candidatesRef.current.clear();
    remoteIdsRef.current.clear();
    readyPeersRef.current.clear();
    pendingAcceptsRef.current.clear();
    remoteStreamsRef.current.clear();
    detachRemoteAudio();
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    screenStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    screenStreamRef.current = null;
    callIdRef.current = "";
    callStartedAtRef.current = null;
    initiatedRef.current = false;
    setRemoteStreams({});
    setConnectionStatus("connecting");
    setMuted(false);
    setCameraOn(true);
    setSharingScreen(false);
    changeStatus("idle");
  }, [changeStatus, closeAllPeers, conversationId, currentUserId, detachRemoteAudio, onError, sendSignal, supabase]);

  const activateCallHandoff = useCallback(async () => {
    const handoff = pendingCallHandoffRef.current ?? consumeIncomingCallHandoff(conversationId);
    if (!handoff) return;
    if (!channelReady) {
      pendingCallHandoffRef.current = handoff;
      return;
    }
    if (statusRef.current !== "idle"
      && !(statusRef.current === "ringing" && callIdRef.current === handoff.callId)) {
      handoff.stream.getTracks().forEach((track) => track.stop());
      pendingCallHandoffRef.current = null;
      return;
    }

    pendingCallHandoffRef.current = null;
    callIdRef.current = handoff.callId;
    modeRef.current = handoff.mode;
    initiatedRef.current = false;
    callStartedAtRef.current = Date.now();
    remoteIdsRef.current.add(handoff.callerId);
    localStreamRef.current = handoff.stream;
    setMode(handoff.mode);
    setCallerName(handoff.callerName);
    setCameraOn(handoff.mode === "video");
    setMuted(false);
    setConnectionStatus("connecting");
    changeStatus("calling");
    const ready = await sendSignal({
      kind: "ready",
      call_id: handoff.callId,
      to_user_id: handoff.callerId,
    });
    const accepted = ready && await sendSignal({
      kind: "accept",
      call_id: handoff.callId,
      to_user_id: handoff.callerId,
    });
    if (!accepted) await finishCall(false, false);
  }, [channelReady, changeStatus, conversationId, finishCall, sendSignal]);

  const sendPeerOffer = useCallback(async (signal: Signal) => {
    const peer = await createPeer(signal.from_user_id);
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const sent = await sendSignal({
      kind: "offer",
      call_id: signal.call_id,
      to_user_id: signal.from_user_id,
      description: peer.localDescription ?? offer,
    });
    if (!sent) throw new Error("Could not send the WebRTC offer.");
  }, [createPeer, sendSignal]);

  const flushCandidates = useCallback(async (peerId: string, peer: RTCPeerConnection) => {
    if (!peer.remoteDescription) return;
    const queued = candidatesRef.current.get(peerId) ?? [];
    candidatesRef.current.delete(peerId);
    for (const candidate of queued) await peer.addIceCandidate(candidate);
  }, []);

  const handleSignal = useCallback(async (value: unknown) => {
    if (!isSignal(value) || value.from_user_id === currentUserId) return;
    const signal = value;
    if (signal.to_user_id !== "*" && signal.to_user_id !== "all" && signal.to_user_id !== currentUserId) return;
    if (signal.kind === "invite") {
      if (statusRef.current !== "idle" || !signal.mode || (signal.to_user_id === "all" && !signal.call_id)) return;
      callIdRef.current = signal.call_id;
      modeRef.current = signal.mode;
      initiatedRef.current = false;
      remoteIdsRef.current.add(signal.from_user_id);
      setMode(signal.mode);
      setCallerName(signal.from_name ?? "A conversation member");
      changeStatus("ringing");
      sendSignal({ kind: "ready", call_id: signal.call_id, to_user_id: signal.from_user_id });
      return;
    }
    if (signal.call_id !== callIdRef.current) return;
    if (signal.kind === "ready" && initiatedRef.current) {
      readyPeersRef.current.add(signal.from_user_id);
      const pendingAccept = pendingAcceptsRef.current.get(signal.from_user_id);
      if (pendingAccept) {
        pendingAcceptsRef.current.delete(signal.from_user_id);
        try {
          await sendPeerOffer(pendingAccept);
        } catch (caught) {
          if (signal.call_id === callIdRef.current) {
            onError(caught instanceof Error ? caught.message : "Could not start the peer connection.");
          }
        }
      }
      return;
    }
    if (signal.kind === "accept" && initiatedRef.current) {
      if (!readyPeersRef.current.has(signal.from_user_id)) {
        pendingAcceptsRef.current.set(signal.from_user_id, signal);
        return;
      }
      try {
        await sendPeerOffer(signal);
      } catch (caught) {
        if (signal.call_id === callIdRef.current) {
          onError(caught instanceof Error ? caught.message : "Could not start the peer connection.");
        }
      }
      return;
    }
    if (signal.kind === "decline") {
      await finishCall(false, initiatedRef.current);
      return;
    }
    if (signal.kind === "end") {
      await finishCall(false, initiatedRef.current);
      return;
    }
    if (signal.kind === "offer" && signal.description) {
      try {
        const peer = await createPeer(signal.from_user_id);
        await peer.setRemoteDescription(signal.description);
        await flushCandidates(signal.from_user_id, peer);
        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);
        sendSignal({
          kind: "answer",
          call_id: signal.call_id,
          to_user_id: signal.from_user_id,
          description: peer.localDescription ?? answer,
        });
      } catch (caught) {
        if (signal.call_id !== callIdRef.current) return;
        onError(caught instanceof Error ? caught.message : "Could not answer the call.");
        await finishCall(true, false);
      }
      return;
    }
    if (signal.kind === "answer" && signal.description) {
      const peer = peersRef.current.get(signal.from_user_id);
      if (peer) {
        try {
          await peer.setRemoteDescription(signal.description);
          await flushCandidates(signal.from_user_id, peer);
        } catch (caught) {
          onError(caught instanceof Error ? caught.message : "Could not finish connecting the call.");
        }
      }
      return;
    }
    if (signal.kind === "ice" && signal.candidate) {
      const peer = peersRef.current.get(signal.from_user_id);
      if (peer?.remoteDescription) {
        try {
          await peer.addIceCandidate(signal.candidate);
        } catch (caught) {
          onError(caught instanceof Error ? caught.message : "Could not add a network candidate.");
        }
      } else {
        const queued = candidatesRef.current.get(signal.from_user_id) ?? [];
        queued.push(signal.candidate);
        candidatesRef.current.set(signal.from_user_id, queued);
      }
    }
  }, [changeStatus, createPeer, currentUserId, finishCall, flushCandidates, onError, sendPeerOffer, sendSignal]);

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
      closeAllPeers();
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      screenStreamRef.current?.getTracks().forEach((track) => track.stop());
      pendingCallHandoffRef.current?.stream.getTracks().forEach((track) => track.stop());
      pendingCallHandoffRef.current = null;
      localStreamRef.current = null;
      screenStreamRef.current = null;
      detachRemoteAudio();
      if (channelRef.current) {
        void supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }
    };
  }, [closeAllPeers, conversationId, currentUserId, detachRemoteAudio, onError, sendSignal, supabase]);

  useEffect(() => {
    const activate = () => { void activateCallHandoff(); };
    window.addEventListener("ziza-call-handoff", activate);
    if (channelReady) activate();
    return () => window.removeEventListener("ziza-call-handoff", activate);
  }, [activateCallHandoff, channelReady]);

  useEffect(() => {
    const finishIncomingCall = (event: Event) => {
      const callId = (event as CustomEvent<unknown>).detail;
      if (typeof callId === "string" && callId === callIdRef.current) {
        void finishCall(false, false);
      }
    };
    window.addEventListener("ziza-call-finished", finishIncomingCall);
    return () => window.removeEventListener("ziza-call-finished", finishIncomingCall);
  }, [finishCall]);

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
      readyPeersRef.current.clear();
      pendingAcceptsRef.current.clear();
      setConnectionStatus("connecting");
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
        if (notificationError) console.warn("Push delivery warning after call started.", notificationError);
      }).catch((caught: unknown) => {
        console.warn("Push delivery warning after call started.", caught);
      });
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : "Could not start the call.");
      await finishCall(false, false);
    }
  }

  async function acceptCall() {
    if (statusRef.current !== "ringing" || !callIdRef.current) return;
    if (!channelReady) {
      onError("Call signaling is reconnecting. Wait a moment before accepting.");
      return;
    }
    try {
      await getLocalStream(modeRef.current);
      callStartedAtRef.current = Date.now();
      setConnectionStatus("connecting");
      changeStatus("calling");
      const callerId = remoteIdsRef.current.values().next().value as string | undefined;
      await sendSignal({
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

  const connectionLabel = connectionStatus === "connected"
    ? "Connected"
    : connectionStatus === "reconnecting"
      ? "Reconnecting network..."
      : "Connecting...";

  return (
    <>
      <button className="icon-button" title="Start voice call" disabled={!channelReady || status !== "idle"} onClick={() => void startCall("audio")}><Phone size={16} /></button>
      <button className="icon-button" title="Start video call" disabled={!channelReady || status !== "idle"} onClick={() => void startCall("video")}><Video size={16} /></button>
      {status !== "idle" && (
        <div className="call-overlay" role="dialog" aria-modal="true" aria-label="Voice and video call">
          <section className="call-card" onClickCapture={resumeRemotePlayback}>
            <audio className="call-remote-audio" ref={remoteAudioRef} autoPlay playsInline />
            <header className="call-card-head">
              <div>
                <span className="auth-kicker">{status === "ringing" ? "INCOMING CALL" : status === "connected" ? "CONNECTED" : "CALLING"}</span>
                <h2>{status === "ringing" ? callerName : audioOnlyFallback ? "Voice call (no camera found)" : mode === "video" ? "Video call" : "Voice call"}</h2>
                <span className={`call-connection-status ${connectionStatus}`} role="status" aria-live="polite">
                  <i aria-hidden="true" />{connectionLabel}
                </span>
                {cameraBlocked && <span className="call-note" style={{ marginTop: 4, fontSize: 10, color: "#fb7185" }}>No camera found — running audio-only</span>}
              </div>
              <button className="icon-button" type="button" aria-label="Close call panel" onClick={() => void finishCall(true, initiatedRef.current)}><X size={17} /></button>
            </header>
            <div className="call-media-grid">
              {status !== "ringing" && localStreamRef.current && mode === "video" && <MediaTile stream={localStreamRef.current} label="You" />}
              {Object.entries(remoteStreams).map(([peerId, stream]) => <MediaTile key={peerId} stream={stream} label={peerId === callerName ? callerName : "Participant"} audioOnly={!stream.getVideoTracks().length} remote />)}
              {status === "ringing" && <div className="call-ringing"><Phone size={25} /><span>{callerName} is calling you</span></div>}
              {status === "calling" && !Object.keys(remoteStreams).length && <div className="call-ringing"><span className="button-spinner" /><span>Waiting for participants…</span></div>}
            </div>
            <div className="call-actions">
              {status === "ringing" ? (
                <>
                  <button className="secondary-button call-decline" type="button" onClick={declineCall}><PhoneOff size={16} /> Decline</button>
                  <button className="primary-button call-accept" type="button" disabled={!channelReady} onClick={() => void acceptCall()}><Phone size={16} /> Accept</button>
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

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Mic, MicOff, Phone, PhoneOff, PictureInPicture2, ScreenShare, Video, VideoOff, X } from "lucide-react";
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import type { CallSignal, Database, Json } from "@/lib/database.types";
import { consumeIncomingCallHandoff, type IncomingCallHandoff } from "@/lib/call-handoff";

type CallMode = "audio" | "video";
type CallStatus = "idle" | "calling" | "connected";
type CallConnectionStatus = "connecting" | "connected" | "reconnecting";
type CandidateSide = "caller" | "callee";

const fallbackStunServers: RTCIceServer[] = [
  { urls: ["stun:stun.cloudflare.com:3478"] },
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
];

const CALL_SIGNAL_MAX_AGE_MS = 45_000;

function isRecentCallSignal(createdAt: unknown): boolean {
  if (typeof createdAt !== "string") return false;
  const timestamp = Date.parse(createdAt);
  return Number.isFinite(timestamp) && Date.now() - timestamp <= CALL_SIGNAL_MAX_AGE_MS;
}

function descriptionToJson(description: RTCSessionDescription | RTCSessionDescriptionInit): Json {
  return { type: description.type, sdp: description.sdp ?? "" };
}

function parseDescription(value: unknown): RTCSessionDescriptionInit | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const description = value as Record<string, unknown>;
  if ((description.type !== "offer" && description.type !== "answer" && description.type !== "pranswer")
    || typeof description.sdp !== "string") return null;
  return { type: description.type, sdp: description.sdp };
}

function parseCandidate(value: Json): RTCIceCandidateInit | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const candidate = value as Record<string, Json | undefined>;
  if (typeof candidate.candidate !== "string") return null;
  return {
    candidate: candidate.candidate,
    sdpMid: typeof candidate.sdpMid === "string" ? candidate.sdpMid : null,
    sdpMLineIndex: typeof candidate.sdpMLineIndex === "number" ? candidate.sdpMLineIndex : null,
    usernameFragment: typeof candidate.usernameFragment === "string" ? candidate.usernameFragment : null,
  };
}

function sanitizeIceServers(value: unknown): RTCIceServer[] {
  const sanitized = fallbackStunServers.map((server) => ({ urls: [...(server.urls as string[])] }));
  const seenUrls = new Set(fallbackStunServers.flatMap((server) => server.urls as string[]));
  if (!Array.isArray(value)) return sanitized;

  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const server = entry as Record<string, unknown>;
    const rawUrls = typeof server.urls === "string"
      ? [server.urls]
      : Array.isArray(server.urls)
        ? server.urls.filter((url): url is string => typeof url === "string")
        : [];
    const username = typeof server.username === "string" ? server.username.trim() : "";
    const credential = typeof server.credential === "string" ? server.credential.trim() : "";
    const hasCredentials = username.length > 0 && credential.length > 0;
    const urls = rawUrls.map((rawUrl) => rawUrl.trim()).filter((url) => {
      const match = /^(stun|stuns|turn|turns):(.+)$/i.exec(url);
      if (!match) return false;
      const endpoint = match[2].split("?")[0];
      if (!endpoint || endpoint.startsWith("/") || endpoint.startsWith(":") || /\s/.test(endpoint)) return false;
      return (match[1].toLowerCase() === "stun" || match[1].toLowerCase() === "stuns" || hasCredentials)
        && !seenUrls.has(url);
    });
    if (!urls.length) continue;

    urls.forEach((url) => seenUrls.add(url));
    const includesTurn = urls.some((url) => /^turns?:/i.test(url));
    sanitized.push({
      urls,
      ...(includesTurn ? { username, credential } : {}),
    });
  }
  return sanitized;
}

function getIceServerEntries(value: unknown): unknown[] | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const iceServers = (value as Record<string, unknown>).iceServers;
  if (Array.isArray(iceServers)) return iceServers;
  if (typeof iceServers === "object" && iceServers !== null) return [iceServers];
  return null;
}

async function getIceServers(
  supabase: SupabaseClient<Database>,
  onError: (message: string) => void,
): Promise<RTCIceServer[]> {
  const iceServers: unknown[] = [];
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
    return sanitizeIceServers(iceServers);
  }
  if (error) {
    console.warn("Could not retrieve Cloudflare TURN credentials.", error);
    onError("Cloudflare TURN credentials are unavailable; trying the configured ICE fallback.");
    return sanitizeIceServers(iceServers);
  }
  const cloudflareIceServers = getIceServerEntries(data);
  if (!cloudflareIceServers) {
    console.warn("The TURN credentials function returned an invalid ICE server list.");
    onError("Cloudflare TURN credentials are unavailable; trying the configured ICE fallback.");
    return sanitizeIceServers(iceServers);
  }

  iceServers.push(...sanitizeIceServers(cloudflareIceServers));
  return sanitizeIceServers(iceServers);
}

async function sendCallNotification(
  supabase: SupabaseClient<Database>,
  conversationId: string,
  fromUserId: string,
  fromName: string,
  recipientSignals: Array<{ userId: string; signalId: string }>,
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
    for (const recipient of recipientSignals) {
      const result = await channel.send({
        type: "broadcast",
        event: "invite",
        payload: {
          kind: "invite",
          conversation_id: conversationId,
          signal_id: recipient.signalId,
          call_id: callId,
          from_user_id: fromUserId,
          from_name: fromName,
          to_user_id: recipient.userId,
          mode,
        },
      });
      if (result !== "ok") throw new Error("Call notification could not be delivered.");
    }
  } finally {
    await supabase.removeChannel(channel);
  }
}

function MediaTile({ stream, label, audioOnly = false, remote = false, peerId }: {
  stream: MediaStream;
  label: string;
  audioOnly?: boolean;
  remote?: boolean;
  peerId?: string;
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
      {!audioOnly && <video className={remote ? "call-remote-video" : undefined} data-peer-id={peerId} ref={videoRef} autoPlay playsInline muted />}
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
  const pendingCandidatesRef = useRef(new Map<string, Array<{ signalId: string; candidate: RTCIceCandidateInit }>>());
  const pendingLocalCandidatesRef = useRef(new Map<string, RTCIceCandidateInit[]>());
  const signalIdsByPeerRef = useRef(new Map<string, string>());
  const signalRowsRef = useRef(new Map<string, CallSignal>());
  const peerBySignalIdRef = useRef(new Map<string, string>());
  const candidateSidesRef = useRef(new Map<string, CandidateSide>());
  const seenCandidatesRef = useRef(new Map<string, Set<string>>());
  const signalChannelsRef = useRef(new Map<string, RealtimeChannel>());
  const signalPollTimersRef = useRef(new Map<string, number>());
  const signalReadErrorsRef = useRef(new Set<string>());
  const processingSignalRowsRef = useRef(new Set<string>());
  const initiatedRef = useRef(false);
  const callStartedAtRef = useRef<number | null>(null);
  const signalRowHandlerRef = useRef<(row: CallSignal) => void>(() => undefined);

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

  const appendCandidate = useCallback(async (
    signalId: string,
    candidate: RTCIceCandidateInit,
    side: CandidateSide,
  ) => {
    const { error } = await supabase.rpc("append_call_candidate", {
      p_signal_id: signalId,
      p_candidate: {
        candidate: candidate.candidate ?? "",
        sdpMid: candidate.sdpMid ?? null,
        sdpMLineIndex: candidate.sdpMLineIndex ?? null,
        usernameFragment: candidate.usernameFragment ?? null,
      },
      p_candidate_side: side,
    });
    if (error) {
      onError(`Could not sync a call network candidate: ${error.message}`);
    }
  }, [onError, supabase]);

  const registerSignalRow = useCallback((peerId: string, row: CallSignal, side: CandidateSide) => {
    signalIdsByPeerRef.current.set(peerId, row.id);
    signalRowsRef.current.set(row.id, row);
    peerBySignalIdRef.current.set(row.id, peerId);
    candidateSidesRef.current.set(peerId, side);
    const pending = pendingLocalCandidatesRef.current.get(peerId) ?? [];
    pendingLocalCandidatesRef.current.delete(peerId);
    for (const candidate of pending) void appendCandidate(row.id, candidate, side);
  }, [appendCandidate]);

  const stopSignalWatchers = useCallback(() => {
    for (const timer of signalPollTimersRef.current.values()) window.clearInterval(timer);
    signalPollTimersRef.current.clear();
    for (const channel of signalChannelsRef.current.values()) void supabase.removeChannel(channel);
    signalChannelsRef.current.clear();
  }, [supabase]);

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
    pendingCandidatesRef.current.delete(peerId);
    pendingLocalCandidatesRef.current.delete(peerId);
    remoteStreamsRef.current.delete(peerId);
    setRemoteStreams(Object.fromEntries(remoteStreamsRef.current));
    updateConnectionStatus();
  }, [updateConnectionStatus]);

  const closeAllPeers = useCallback(() => {
    peerCreationVersionRef.current += 1;
    peerCreationsRef.current.clear();
    stopSignalWatchers();
    const peers = peersRef.current;
    peers.forEach((peer) => {
      peer.ontrack = null;
      peer.onicecandidate = null;
      peer.oniceconnectionstatechange = null;
      peer.onconnectionstatechange = null;
      peer.close();
    });
    peers.clear();
  }, [stopSignalWatchers]);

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
      const iceServers = sanitizeIceServers(await getIceServers(supabase, onError));
      if (creationVersion !== peerCreationVersionRef.current || !callIdRef.current) {
        throw new Error("Call ended before the peer connection was ready.");
      }
      const peer = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 10 });
      peersRef.current.set(peerId, peer);
      const localStream = localStreamRef.current;
      localStream?.getTracks().forEach((track) => peer.addTrack(track, localStream));
      peer.onicecandidate = (event) => {
        if (event.candidate) {
          const candidate = event.candidate.toJSON();
          const signalId = signalIdsByPeerRef.current.get(peerId);
          const side = candidateSidesRef.current.get(peerId);
          if (signalId && side) {
            void appendCandidate(signalId, candidate, side);
          } else {
            const queued = pendingLocalCandidatesRef.current.get(peerId) ?? [];
            queued.push(candidate);
            pendingLocalCandidatesRef.current.set(peerId, queued);
          }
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
        const remoteVideo = [...document.querySelectorAll<HTMLVideoElement>(".call-remote-video")]
          .find((element) => element.dataset.peerId === peerId);
        if (remoteVideo) {
          remoteVideo.srcObject = stream;
          void remoteVideo.play().catch(() => {});
        }
        window.requestAnimationFrame(() => {
          const video = [...document.querySelectorAll<HTMLVideoElement>(".call-remote-video")]
            .find((element) => element.dataset.peerId === peerId);
          if (video) {
            video.srcObject = stream;
            void video.play().catch(() => {});
          }
        });
        resumeRemotePlayback();
      };
      peer.oniceconnectionstatechange = () => {
        console.info("[Call] ICE connection state changed.", {
          peerId,
          callId: callIdRef.current,
          state: peer.iceConnectionState,
        });
        updateConnectionStatus();
      };
      peer.onconnectionstatechange = () => {
        console.info("[Call] Peer connection state changed.", {
          peerId,
          callId: callIdRef.current,
          state: peer.connectionState,
        });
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
  }, [appendCandidate, changeStatus, closePeer, onError, resumeRemotePlayback, supabase, updateConnectionStatus]);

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
    const signalIds = [...new Set(signalIdsByPeerRef.current.values())];
    const elapsed = callStartedAtRef.current ? Math.max(0, Math.floor((Date.now() - callStartedAtRef.current) / 1000)) : 0;
    const callMode = modeRef.current;
    const shouldWriteHistory = writeHistory && initiatedRef.current && Boolean(callId);

    closeAllPeers();
    pendingCandidatesRef.current.clear();
    pendingLocalCandidatesRef.current.clear();
    signalIdsByPeerRef.current.clear();
    signalRowsRef.current.clear();
    peerBySignalIdRef.current.clear();
    candidateSidesRef.current.clear();
    seenCandidatesRef.current.clear();
    signalReadErrorsRef.current.clear();
    processingSignalRowsRef.current.clear();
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

    if (notifyPeers) {
      for (const signalId of signalIds) {
        const { error } = await supabase.rpc("end_call_signal", { p_signal_id: signalId });
        if (error) onError(`Call ended locally, but its status could not be synced: ${error.message}`);
      }
    }

    if (shouldWriteHistory) {
      const minutes = Math.floor(elapsed / 60);
      const seconds = elapsed % 60;
      const title = callMode === "video" ? "Video call" : "Voice call";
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
  }, [changeStatus, closeAllPeers, conversationId, currentUserId, detachRemoteAudio, onError, supabase]);

  const applyRemoteCandidates = useCallback(async (row: CallSignal, peerId: string) => {
    const peer = peersRef.current.get(peerId);
    if (!peer) return;
    const remoteCandidates = initiatedRef.current ? row.callee_candidates : row.caller_candidates;
    const seen = seenCandidatesRef.current.get(row.id) ?? new Set<string>();
    seenCandidatesRef.current.set(row.id, seen);
    for (const value of remoteCandidates) {
      const candidate = parseCandidate(value);
      if (!candidate) continue;
      const key = JSON.stringify(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!peer.remoteDescription) {
        const queued = pendingCandidatesRef.current.get(peerId) ?? [];
        queued.push({ signalId: row.id, candidate });
        pendingCandidatesRef.current.set(peerId, queued);
        continue;
      }
      try {
        await peer.addIceCandidate(candidate);
      } catch (caught) {
        seen.delete(key);
        onError(caught instanceof Error ? caught.message : "Could not add a call network candidate.");
      }
    }
  }, [onError]);

  const flushPendingCandidates = useCallback(async (peerId: string) => {
    const peer = peersRef.current.get(peerId);
    if (!peer?.remoteDescription) return;
    const pending = pendingCandidatesRef.current.get(peerId) ?? [];
    pendingCandidatesRef.current.delete(peerId);
    for (const { signalId, candidate } of pending) {
      try {
        await peer.addIceCandidate(candidate);
      } catch (caught) {
        seenCandidatesRef.current.get(signalId)?.delete(JSON.stringify(candidate));
        onError(caught instanceof Error ? caught.message : "Could not add a queued call network candidate.");
      }
    }
  }, [onError]);

  const processCallSignalRow = useCallback(async (row: CallSignal) => {
    if (row.call_id !== callIdRef.current || processingSignalRowsRef.current.has(row.id)) return;
    processingSignalRowsRef.current.add(row.id);
    try {
      signalRowsRef.current.set(row.id, row);
      const peerId = peerBySignalIdRef.current.get(row.id);
      if (!peerId) return;

      if (row.status === "ended") {
        closePeer(peerId);
        const allSignalsEnded = [...signalRowsRef.current.values()].length > 0
          && [...signalRowsRef.current.values()].every((signal) => signal.status === "ended");
        if (!initiatedRef.current || allSignalsEnded) {
          await finishCall(false, initiatedRef.current);
        }
        return;
      }

      const peer = peersRef.current.get(peerId);
      if (!peer) return;
      if (initiatedRef.current && row.status === "accepted" && row.answer && !peer.remoteDescription) {
        const answer = parseDescription(row.answer);
        if (!answer) throw new Error("The accepted call has an invalid SDP answer.");
        await peer.setRemoteDescription(new RTCSessionDescription(answer));
        if (row.call_id !== callIdRef.current) return;
        await flushPendingCandidates(peerId);
        changeStatus("connected");
      }
      await applyRemoteCandidates(row, peerId);
    } catch (caught) {
      if (row.call_id === callIdRef.current) {
        onError(caught instanceof Error ? caught.message : "Could not sync the call signal.");
      }
    } finally {
      processingSignalRowsRef.current.delete(row.id);
    }
  }, [applyRemoteCandidates, changeStatus, closePeer, finishCall, flushPendingCandidates, onError]);

  signalRowHandlerRef.current = (row) => { void processCallSignalRow(row); };

  const pollCallSignal = useCallback(async (signalId: string) => {
    const { data, error } = await supabase
      .from("call_signals")
      .select("*")
      .eq("id", signalId)
      .maybeSingle();
    if (error) {
      if (!signalReadErrorsRef.current.has(signalId)) {
        signalReadErrorsRef.current.add(signalId);
        console.warn("Could not poll the persisted call signal.", error);
      }
      return;
    }
    if (data) signalRowHandlerRef.current(data);
  }, [supabase]);

  const watchCallSignal = useCallback((signalId: string) => {
    if (signalChannelsRef.current.has(signalId)) return;
    const channel = supabase
      .channel(`call-signal:${signalId}:${crypto.randomUUID()}`)
      .on("postgres_changes", {
        event: "UPDATE",
        schema: "public",
        table: "call_signals",
        filter: `id=eq.${signalId}`,
      }, (payload) => {
        signalRowHandlerRef.current(payload.new as CallSignal);
      })
      .subscribe((nextStatus) => {
        if (nextStatus === "CHANNEL_ERROR" || nextStatus === "TIMED_OUT") {
          console.warn("Call signal Realtime disconnected; incremental polling remains active.");
        }
      });
    signalChannelsRef.current.set(signalId, channel);
    const timer = window.setInterval(() => { void pollCallSignal(signalId); }, 1500);
    signalPollTimersRef.current.set(signalId, timer);
    void pollCallSignal(signalId);
  }, [pollCallSignal, supabase]);

  const activateCallHandoff = useCallback(async () => {
    const handoff = consumeIncomingCallHandoff(conversationId);
    if (!handoff) return;
    if (statusRef.current !== "idle" && callIdRef.current !== handoff.callId) {
      handoff.stream.getTracks().forEach((track) => track.stop());
      return;
    }

    callIdRef.current = handoff.callId;
    signalIdsByPeerRef.current.set(handoff.callerId, handoff.signalId);
    modeRef.current = handoff.mode;
    initiatedRef.current = false;
    callStartedAtRef.current = Date.now();
    localStreamRef.current = handoff.stream;
    setMode(handoff.mode);
    setCallerName(handoff.callerName);
    setCameraOn(handoff.mode === "video");
    setMuted(false);
    setConnectionStatus("connecting");
    changeStatus("calling");
    const { data: row, error } = await supabase
      .from("call_signals")
      .select("*")
      .eq("id", handoff.signalId)
      .eq("callee_id", currentUserId)
      .single();
    if (error) throw error;
    if (row.status !== "ringing" || !isRecentCallSignal(row.created_at)) {
      throw new Error("This call has already ended or expired.");
    }
    const offer = parseDescription(row.offer);
    if (!offer) throw new Error("The caller's SDP offer is invalid.");

    const peer = await createPeer(handoff.callerId);
    registerSignalRow(handoff.callerId, row, "callee");
    await peer.setRemoteDescription(new RTCSessionDescription(offer));
    await flushPendingCandidates(handoff.callerId);
    await applyRemoteCandidates(row, handoff.callerId);
    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    const answerJson = descriptionToJson(peer.localDescription ?? answer);
    const { data: accepted, error: acceptError } = await supabase.rpc("respond_to_call_signal", {
      p_signal_id: row.id,
      p_status: "accepted",
      p_answer: answerJson,
    });
    if (acceptError) throw acceptError;
    if (!accepted) throw new Error("The caller ended the call before it could be accepted.");
    const acceptedRow = { ...row, status: "accepted" as const, answer: answerJson };
    signalRowsRef.current.set(row.id, acceptedRow);
    watchCallSignal(row.id);
    changeStatus("connected");
  }, [applyRemoteCandidates, changeStatus, conversationId, createPeer, currentUserId, flushPendingCandidates, registerSignalRow, supabase, watchCallSignal]);

  useEffect(() => {
    const activate = () => {
      void activateCallHandoff().catch((caught: unknown) => {
        onError(caught instanceof Error ? caught.message : "Could not answer the call.");
        void finishCall(true, false);
      });
    };
    window.addEventListener("ziza-call-handoff", activate);
    activate();
    const signalIdsByPeer = signalIdsByPeerRef.current;
    return () => {
      const activeSignalIds = [...new Set(signalIdsByPeer.values())];
      for (const signalId of activeSignalIds) {
        void supabase.rpc("end_call_signal", { p_signal_id: signalId }).then(({ error }) => {
          if (error) console.warn("Could not persist call end during component cleanup.", error);
        });
      }
      window.removeEventListener("ziza-call-handoff", activate);
      closeAllPeers();
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      screenStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
      screenStreamRef.current = null;
      detachRemoteAudio();
    };
  }, [activateCallHandoff, closeAllPeers, detachRemoteAudio, finishCall, onError, supabase]);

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
    if (statusRef.current !== "idle") return;
    try {
      await getLocalStream(nextMode);
      const { data: members, error: membersError } = await supabase
        .from("conversation_members")
        .select("user_id")
        .eq("conversation_id", conversationId)
        .neq("user_id", currentUserId);
      if (membersError) throw membersError;
      if (!members?.length) throw new Error("This conversation has no other members to call.");
      const { data: priorSignals, error: priorSignalsError } = await supabase
        .from("call_signals")
        .select("id")
        .in("status", ["ringing", "accepted"])
        .or(`caller_id.eq.${currentUserId},callee_id.eq.${currentUserId}`);
      if (priorSignalsError) throw priorSignalsError;
      for (const signal of priorSignals ?? []) {
        const { error: endError } = await supabase.rpc("end_call_signal", { p_signal_id: signal.id });
        if (endError) throw endError;
      }
      callIdRef.current = crypto.randomUUID();
      callStartedAtRef.current = Date.now();
      initiatedRef.current = true;
      setConnectionStatus("connecting");
      changeStatus("calling");
      const newSignals: Array<{ userId: string; signalId: string }> = [];
      const rows: Array<{ peerId: string; row: CallSignal }> = [];
      for (const member of members) {
        const peer = await createPeer(member.user_id);
        const offer = await peer.createOffer();
        await peer.setLocalDescription(offer);
        const { data: row, error: insertError } = await supabase
          .from("call_signals")
          .insert({
            call_id: callIdRef.current,
            conversation_id: conversationId,
            caller_id: currentUserId,
            callee_id: member.user_id,
            call_type: modeRef.current,
            status: "ringing",
            offer: descriptionToJson(peer.localDescription ?? offer),
          })
          .select("*")
          .single();
        if (insertError) throw insertError;
        registerSignalRow(member.user_id, row, "caller");
        rows.push({ peerId: member.user_id, row });
        newSignals.push({ userId: member.user_id, signalId: row.id });
      }

      for (const { row } of rows) {
        watchCallSignal(row.id);
        void processCallSignalRow(row);
      }
      void sendCallNotification(
        supabase,
        conversationId,
        currentUserId,
        displayName,
        newSignals,
        callIdRef.current,
        modeRef.current,
      ).catch((caught: unknown) => {
        console.warn("Call alert broadcast failed; the persisted call signal remains available.", caught);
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
      await finishCall(true, false);
    }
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
      <button className="icon-button" title="Start voice call" disabled={status !== "idle"} onClick={() => void startCall("audio")}><Phone size={16} /></button>
      <button className="icon-button" title="Start video call" disabled={status !== "idle"} onClick={() => void startCall("video")}><Video size={16} /></button>
      {status !== "idle" && (
        <div className="call-overlay" role="dialog" aria-modal="true" aria-label="Voice and video call">
          <section className="call-card" onClickCapture={resumeRemotePlayback}>
            <audio className="call-remote-audio" ref={remoteAudioRef} autoPlay playsInline />
            <header className="call-card-head">
              <div>
                <span className="auth-kicker">{status === "connected" ? "CONNECTED" : "CALLING"}</span>
                <h2>{!initiatedRef.current ? callerName : audioOnlyFallback ? "Voice call (no camera found)" : mode === "video" ? "Video call" : "Voice call"}</h2>
                <span className={`call-connection-status ${connectionStatus}`} role="status" aria-live="polite">
                  <i aria-hidden="true" />{connectionLabel}
                </span>
                {cameraBlocked && <span className="call-note" style={{ marginTop: 4, fontSize: 10, color: "#fb7185" }}>No camera found — running audio-only</span>}
              </div>
              <button className="icon-button" type="button" aria-label="Close call panel" onClick={() => void finishCall(true, initiatedRef.current)}><X size={17} /></button>
            </header>
            <div className="call-media-grid">
              {localStreamRef.current && mode === "video" && <MediaTile stream={localStreamRef.current} label="You" />}
              {Object.entries(remoteStreams).map(([peerId, stream]) => <MediaTile key={peerId} stream={stream} label={!initiatedRef.current ? callerName : "Participant"} audioOnly={!stream.getVideoTracks().length} remote peerId={peerId} />)}
              {status === "calling" && !Object.keys(remoteStreams).length && <div className="call-ringing"><span className="button-spinner" /><span>Waiting for participants…</span></div>}
            </div>
            <div className="call-actions">
              <button className={`secondary-button ${muted ? "call-active" : ""}`} type="button" onClick={toggleMute}>{muted ? <MicOff size={16} /> : <Mic size={16} />}{muted ? "Unmute" : "Mute"}</button>
              {mode === "video" && <button className="secondary-button" type="button" onClick={toggleCamera}>{cameraOn ? <Video size={16} /> : <VideoOff size={16} />}{cameraOn ? "Camera off" : "Camera on"}</button>}
              {mode === "video" && <button className={`secondary-button ${sharingScreen ? "call-active" : ""}`} type="button" onClick={() => void toggleScreenShare()}><ScreenShare size={16} />{sharingScreen ? "Stop sharing" : "Share screen"}</button>}
              {mode === "video" && <button className="secondary-button" type="button" onClick={() => void openPictureInPicture()}><PictureInPicture2 size={16} /> Picture-in-picture</button>}
              <button className="call-hangup" type="button" aria-label="End call" onClick={() => void finishCall(true, initiatedRef.current)}><PhoneOff size={17} /></button>
            </div>
            <p className="call-note">Peer-to-peer media. Call quality and connectivity depend on both networks.</p>
          </section>
        </div>
      )}
    </>
  );
}

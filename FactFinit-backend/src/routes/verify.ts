import { Router, Request, Response, NextFunction } from 'express';
import { VerifyRequest } from '../interfaces/verifyRequest';
import { TranscriptSegment } from '../interfaces/transcript';
import { detectPlatform } from '../utils/platformDetector';
import { extractYouTubeId } from '../utils/youtubeIdExtractor';
import { extractInstagramId } from '../utils/instagramIdExtractor';
import { fetchYouTubeTranscript } from '../services/youtubeTranscript';
import { fetchInstagramTranscript } from '../services/instagramTranscript';
import { normalizeTranscript } from '../services/factChecker';
import { TranscriptModel } from '../models/transcriptModel';
import dotenv from 'dotenv';
import axios from 'axios';

dotenv.config();

const RAG_API_URL = process.env.RAG_API_URL || 'http://localhost:8000/query';

const router = Router();

router.post('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { videoURL, platform: providedPlatform, language }: VerifyRequest = req.body;

    if (!videoURL?.trim()) throw new Error('videoURL is required and cannot be empty');

    let cleanedURL = videoURL.trim();
    if (!/^https?:\/\//i.test(cleanedURL)) cleanedURL = `https://${cleanedURL}`;
    try { new URL(cleanedURL); } catch { throw new Error('Invalid videoURL format'); }

    const normalizedPlatform = providedPlatform
      ? providedPlatform.toLowerCase() === 'youtube'
        ? 'YouTube'
        : providedPlatform.toLowerCase() === 'instagram'
        ? 'Instagram'
        : providedPlatform
      : detectPlatform(cleanedURL);

    if (normalizedPlatform === 'Unknown') throw new Error('Unsupported platform');

    // Check cached transcript
    const cached = await TranscriptModel.findOne({ videoURL: cleanedURL }).lean();
    if (cached) {
      return res.status(200).json({
        message: 'Transcript retrieved from cache',
        data: {
          videoURL: cleanedURL,
          platform: normalizedPlatform,
          transcript: (cached as any).transcriptText,
          normalizedTranscript: (cached as any).normalizedTranscript,
          ragAnswer: (cached as any).ragAnswer,
        },
      });
    }

    const desiredLanguages = ['en', 'hi', 'ta', 'bn', 'mr'];
    if (language && !desiredLanguages.includes(language)) desiredLanguages.push(language);

    // Fetch transcript
    let transcript: Record<string, any>;
    if (normalizedPlatform === 'YouTube') {
      const videoId = extractYouTubeId(cleanedURL);
      if (!videoId) throw new Error('Could not extract YouTube video ID');
      transcript = await fetchYouTubeTranscript(videoId, desiredLanguages);
    } else if (normalizedPlatform === 'Instagram') {
      const videoId = extractInstagramId(cleanedURL);
      if (!videoId) throw new Error('Could not extract Instagram video ID');
      transcript = await fetchInstagramTranscript(cleanedURL, desiredLanguages);
    } else {
      throw new Error('Platform not supported');
    }

    if (!transcript || !Object.keys(transcript).length) {
      return res.status(404).json({ status: 'error', message: 'Transcript not found for this video.' });
    }

    const { normalizedTranscript } = await normalizeTranscript(transcript);

    const transcriptText: Record<string, string> = {};
    for (const lang in transcript) {
      const snippets = transcript[lang];
      if (Array.isArray(snippets)) {
        transcriptText[lang] = snippets.map((s: TranscriptSegment) => s.text?.trim()).filter(Boolean).join(' ');
      } else if (typeof snippets === 'string') {
        transcriptText[lang] = snippets;
      }
    }

    // Call RAG endpoint exactly like Swagger/cURL
    const queryText = transcriptText['en'] || Object.values(transcriptText)[0];
    let ragAnswer: string | null = null;

    try {
      const response = await axios.post(
        RAG_API_URL,
        { query: queryText },       // matches Swagger body
        { headers: { 'accept': 'application/json', 'Content-Type': 'application/json' } } // matches Swagger headers
      );
      console.log('RAG API response:', response.data);
      ragAnswer = response.data?.answer || 'OUT OF CONTEXT';
    } catch (err: any) {
      console.error('Error calling RAG API:', err.response?.data || err.message || err);
      ragAnswer = 'OUT OF CONTEXT';
    }

    // Save transcript + RAG answer
    await TranscriptModel.create({ videoURL: cleanedURL, platform: normalizedPlatform, transcript, transcriptText, normalizedTranscript, ragAnswer });

    res.status(200).json({
      message: 'Transcript processed successfully',
      data: { videoURL: cleanedURL, platform: normalizedPlatform, transcript: transcriptText, normalizedTranscript, ragAnswer },
    });
  } catch (error) {
    next(error);
  }
});

export default router;

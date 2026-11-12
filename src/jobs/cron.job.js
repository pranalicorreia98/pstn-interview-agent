/**
 * Cron Job
 *
 * Polls for scheduled phone interviews and initiates outbound calls.
 * Runs every N minutes (configurable via CRON_INTERVAL_MINUTES).
 */

const logger = require('../utils/logger');
const databaseService = require('../services/database.service');
const telephonyService = require('../services/telephony.service');
const phoneAgentService = require('../services/phoneAgent.service');
const interviewBrain = require('../services/interviewBrain.service');
const transcriptService = require('../services/transcript.service');

class CronJob {
  constructor() {
    this.intervalMinutes = parseInt(process.env.CRON_INTERVAL_MINUTES) || 1;
    this.intervalId = null;
    this.isRunning = false;
    this.lastRunTime = null;
    // Calls due within the fetch window wait here until their exact scheduled_for, so they
    // ring on time instead of up to FETCH_WINDOW_MINUTES early. id -> { timer, scheduledFor }.
    // The row is NOT claimed until the timer fires: a restart or a reschedule in between
    // just leaves it 'scheduled' for the next poll to pick up again.
    this.dueTimers = new Map();
  }

  /**
   * Start the cron job
   */
  start() {
    if (this.intervalId) {
      logger.warn('Cron job already running');
      return;
    }

    logger.info('Starting cron job', { intervalMinutes: this.intervalMinutes });

    // Run immediately on start
    this.runCycle();

    // Then run on interval
    this.intervalId = setInterval(() => {
      this.runCycle();
    }, this.intervalMinutes * 60 * 1000);
  }

  /**
   * Stop the cron job
   */
  stop() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      logger.info('Cron job stopped');
    }
    for (const { timer } of this.dueTimers.values()) clearTimeout(timer);
    this.dueTimers.clear();
  }

  /**
   * Get job status
   */
  getStatus() {
    return {
      running: !!this.intervalId,
      intervalMinutes: this.intervalMinutes,
      lastRunTime: this.lastRunTime,
      activeCallCount: phoneAgentService.getActiveCallCount(),
      callsWaitingForScheduledTime: this.dueTimers.size,
    };
  }

  /**
   * Run a single cron cycle
   */
  async runCycle() {
    if (this.isRunning) {
      logger.debug('Skipping cron cycle - previous cycle still running');
      return;
    }

    this.isRunning = true;
    this.lastRunTime = new Date().toISOString();

    try {
      logger.debug('Running cron cycle');

      // Check if telephony is configured
      if (!telephonyService.isConfigured()) {
        logger.warn('Telephony service not configured - skipping cycle');
        return;
      }

      // Check business hours
      if (!telephonyService.isWithinBusinessHours()) {
        logger.debug('Outside business hours - skipping cycle');
        return;
      }

      // Check if we can accept more calls
      if (!phoneAgentService.canAcceptCall()) {
        logger.debug('Max concurrent calls reached - skipping cycle');
        return;
      }

      // Fetch scheduled phone interviews
      const interviews = await databaseService.fetchScheduledPhoneInterviews();

      if (interviews.length === 0) {
        logger.debug('No scheduled phone interviews found');
        return;
      }

      logger.info('Found scheduled phone interviews', { count: interviews.length });

      // Process interviews (respecting concurrent call limit)
      for (const interview of interviews) {
        // Not due yet (inside the look-ahead window): dial at its exact time instead of now
        const dueInMs = new Date(interview.scheduled_for).getTime() - Date.now();
        if (dueInMs > 1000) {
          this.scheduleAtDueTime(interview, dueInMs);
          continue;
        }

        if (!phoneAgentService.canAcceptCall()) {
          logger.info('Reached max concurrent calls - deferring remaining interviews');
          break;
        }

        try {
          await this.processInterview(interview);
          // Small delay between calls to avoid hitting rate limits
          await this.delay(1000);
        } catch (err) {
          logger.error('Error processing interview', {
            interviewId: interview.id,
            error: err.message,
          });
          // Mark as failed so we don't retry immediately
          await databaseService.markCallFailed(interview.id, 'failed', err.message);
        }
      }
    } catch (err) {
      logger.error('Cron cycle error', { error: err.message });
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Arm (or re-arm, if the row was rescheduled) a timer that dials this interview at its
   * scheduled_for. Idempotent across poll cycles.
   */
  scheduleAtDueTime(interview, dueInMs) {
    const existing = this.dueTimers.get(interview.id);
    if (existing && existing.scheduledFor === interview.scheduled_for) return;
    if (existing) clearTimeout(existing.timer);

    const timer = setTimeout(() => this.dialWhenDue(interview.id, interview.scheduled_for), dueInMs);
    this.dueTimers.set(interview.id, { timer, scheduledFor: interview.scheduled_for });
    logger.info('Phone interview queued to ring at its scheduled time', {
      interviewId: interview.id,
      scheduledFor: interview.scheduled_for,
      inSeconds: Math.round(dueInMs / 1000),
    });
  }

  /**
   * Timer fired at scheduled_for: re-read the row (it may have been cancelled, deleted,
   * rescheduled or already handled) and dial it now. Anything we can't do right now is
   * left as 'scheduled' for the next poll.
   */
  async dialWhenDue(interviewId, scheduledFor) {
    this.dueTimers.delete(interviewId);
    let interview;
    try {
      interview = await databaseService.getInterviewById(interviewId);
    } catch (err) {
      // DB blip: the row is still 'scheduled', so the next poll dials it (a minute late at worst)
      logger.warn('Could not re-read queued phone interview — leaving for the next poll', { interviewId, error: err.message });
      return;
    }
    try {
      if (!interview || interview.status !== 'scheduled' || interview.deleted) {
        logger.info('Queued phone interview no longer scheduled — not dialing', { interviewId, status: interview?.status });
        return;
      }
      if (new Date(interview.scheduled_for).getTime() !== new Date(scheduledFor).getTime()) {
        logger.info('Queued phone interview was rescheduled — next poll will queue the new time', { interviewId });
        return;
      }
      if (!telephonyService.isWithinBusinessHours() || !phoneAgentService.canAcceptCall()) {
        logger.info('Queued phone interview due but cannot dial right now — leaving for the next poll', { interviewId });
        return;
      }
      logger.info('Phone interview due — dialing', { interviewId, scheduledFor, lateMs: Date.now() - new Date(scheduledFor).getTime() });
      await this.processInterview(interview);
    } catch (err) {
      logger.error('Error dialing queued phone interview', { interviewId, error: err.message });
      // Same as the poll loop: mark failed so it isn't retried in a tight loop
      await databaseService.markCallFailed(interviewId, 'failed', err.message).catch(() => {});
    }
  }

  /**
   * Process a single interview - place call and connect to phone agent
   */
  async processInterview(interview) {
    // The number to dial: the row's column, else bot_config.phone (new PSTN shape)
    let botConfig = interview.bot_config || {};
    if (typeof botConfig === 'string') { try { botConfig = JSON.parse(botConfig); } catch (e) { botConfig = {}; } }
    const phoneNumber = interview.candidate_phone_number || botConfig.phone;

    logger.info('Processing phone interview', {
      interviewId: interview.id,
      candidatePhone: `${String(phoneNumber || '').slice(0, 6)}****`,
    });

    if (!phoneNumber) {
      logger.warn('No phone number on interview — skipping', { interviewId: interview.id });
      await databaseService.markCallFailed(interview.id, 'failed', 'No candidate phone number');
      return;
    }

    // Claim it first (scheduled -> in_progress) so the next cycle — or a second
    // instance — can't dial the same candidate again
    if (!(await databaseService.claimInterview(interview.id))) {
      logger.info('Interview already claimed, skipping', { interviewId: interview.id });
      return;
    }

    // Place the outbound call via LiveKit SIP
    const callInfo = await telephonyService.placeCall({
      interviewId: interview.id,
      phoneNumber,
      callerIdNumber: interview.caller_id_number, // Optional
    });

    // Store room info in database
    await databaseService.storeRoomInfo(
      interview.id,
      callInfo.roomName,
      callInfo.sipParticipantId
    );

    // Generate access token for the bot to join the room
    const token = await telephonyService.generateAccessToken(
      callInfo.roomName,
      `bot-${interview.id}`
    );

    // Same config the Zoom bot builds: topic/skills, candidate name, duration from
    // bot_config, per-stage answer timing. reminderMode => action='remind' (no interview).
    const interviewConfig = interviewBrain.buildSessionConfig(interview);
    const isReminder = interviewConfig.reminderMode === true;

    // Join the room and start the phone agent
    await phoneAgentService.joinCall({
      roomName: callInfo.roomName,
      token,
      livekitUrl: process.env.LIVEKIT_URL,
      interviewId: interview.id,
      interviewConfig,
      onCallComplete: async (result) => {
        await this.handleCallComplete(interview.id, result, isReminder);
      },
    });

    logger.info('Phone agent joined room, waiting for candidate to answer', {
      interviewId: interview.id,
      roomName: callInfo.roomName,
    });
  }

  /**
   * Handle call completion
   */
  async handleCallComplete(interviewId, result, isReminder = false) {
    const { reason, duration, transcript, proctoringData } = result;

    logger.info('Call completed', {
      interviewId,
      reason,
      isReminder,
      durationMs: duration,
      transcriptEntries: transcript?.length || 0,
    });

    try {
      const candidateSpoke = (transcript || []).some(e => e.speaker === 'Candidate');

      // Reminder call: no transcript, no report — it isn't an interview. Just record the
      // outcome: reached the candidate -> completed, otherwise -> missed/error.
      if (isReminder) {
        if (candidateSpoke || reason === 'completed' || reason === 'candidate_hangup') {
          await databaseService.markCallCompleted(interviewId, { duration, reason });
        } else {
          await databaseService.markCallFailed(interviewId, reason);
        }
        return;
      }

      // Interview call: any call where the candidate said something counts — hanging up
      // early or hitting a timeout still gets a transcript and a report.
      if (candidateSpoke || reason === 'completed') {
        await databaseService.markCallCompleted(interviewId, { duration, reason });
        // The transcripts row triggers the report; on failure the recovery sweep retries
        await transcriptService.saveTranscript(interviewId, transcript, proctoringData);
      } else {
        // no answer, busy, voicemail, dial failure, or the candidate never spoke
        await databaseService.markCallFailed(interviewId, reason === 'candidate_hangup' ? 'no_answer' : reason);
      }
    } catch (err) {
      logger.error('Error handling call completion', {
        interviewId,
        error: err.message,
      });
    }
  }

  /**
   * Helper delay function
   */
  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// Singleton
const cronJob = new CronJob();

module.exports = cronJob;

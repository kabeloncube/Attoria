/*
=============================================================================
CLASH OF CLANS DASHBOARD - EVENTS TRACKER
=============================================================================
This module provides event tracking functionality for official CoC API events:
- Countdown timers for Gold Pass seasons
- Event notifications and reminders
- Customizable event preferences
- Integration with dashboard display
*/

class EventsTracker {
    constructor() {
        this.events = new Map();
        this.timers = new Map();
        this.notifications = [];
        this.preferences = this.loadPreferences();
        this.updateInterval = null;
        this.isLoaded = false;
        this.isLoading = false;
        this.loadError = null;
    }

    /*
    =============================================================================
    INITIALIZATION & SETUP
    =============================================================================
    */

    async loadOfficialEvents() {
        this.loadError = null;
        const response = await fetch(`${window.API_BASE || window.location.origin}/api/coc-events`);
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || data.error || 'Could not load official event dates.');

        const now = Date.now();
        const events = (Array.isArray(data.events) ? data.events : [])
            .filter(event =>
                Number.isFinite(Date.parse(event.start_date)) &&
                Number.isFinite(Date.parse(event.end_date)) &&
                (Date.parse(event.end_date) > now || event.raid_status === 'ended')
            )
            .map(event => ({
                id: event.id,
                name: event.title,
                description: event.description,
                raidStatus: event.raid_status,
                startDate: new Date(event.start_date),
                endDate: new Date(event.end_date),
                type: 'official',
                icon: event.event_type === 'clan_capital' ? '🏰' : '🎖️',
                color: '#9b59b6',
                duration: Date.parse(event.end_date) - Date.parse(event.start_date),
                priority: 'medium',
                nextOccurrence: new Date(event.start_date),
                reminderTimes: [24 * 60, 60]
            }));

        this.events.clear();
        events.forEach(event => this.events.set(event.id, event));
        this.preferences = this.loadPreferences();
    }

    /*
    =============================================================================
    DISPLAY & UI FUNCTIONS
    =============================================================================
    */

    /**
     * Generate HTML for events tracker display
     * @param {Object} options - Display options
     * @returns {string} HTML string
     */
    generateEventsHTML(options = {}) {
        const { showOnlyActive = false, maxEvents = 6, showPriority = 'all' } = options;
        
        // Filter and sort events
        let eventsArray = Array.from(this.events.values());
        
        if (showOnlyActive) {
            eventsArray = eventsArray.filter(event => this.isEventActive(event));
        }
        
        if (showPriority !== 'all') {
            eventsArray = eventsArray.filter(event => event.priority === showPriority);
        }
        
        // Sort by next occurrence time
        eventsArray.sort((a, b) => {
            return new Date(a.nextOccurrence) - new Date(b.nextOccurrence);
        });
        
        // Limit number of events
        eventsArray = eventsArray.slice(0, maxEvents);
        
        if (eventsArray.length === 0) {
            return `
                <div class="events-empty">
                    <div class="empty-icon">📅</div>
                    <div class="empty-message">No official season dates available</div>
                    <div class="empty-description">The Clash of Clans API has not provided any current or upcoming Gold Pass dates.</div>
                </div>
            `;
        }
        
        const eventsHTML = eventsArray.map(event => this.generateEventCard(event)).join('');
        
        return `
            <div class="events-grid">
                ${eventsHTML}
            </div>
        `;
    }

    /**
     * Generate HTML for a single event card
     * @param {Object} event - Event object
     * @returns {string} HTML string
     */
    generateEventCard(event) {
        const timeUntil = this.getTimeUntilEvent(event);
        const isActive = this.isEventActive(event);
        const isEnded = event.raidStatus === 'ended';
        const progress = this.getEventProgress(event);
        
        return `
            <div class="event-card ${isActive ? 'active' : isEnded ? 'ended' : 'upcoming'}" data-event-id="${event.id}" style="border-left-color: ${event.color}">
                <div class="event-header">
                    <div class="event-icon">${event.icon}</div>
                    <div class="event-info">
                        <div class="event-name">${event.name}</div>
                        <div class="event-description">${event.description}</div>
                    </div>
                    <div class="event-priority priority-${event.priority}">
                        ${this.getPriorityIcon(event.priority)}
                    </div>
                </div>
                
                <div class="event-countdown">
                    <div class="countdown-display" data-target="${event.nextOccurrence}">
                        ${isEnded ? 'Ended' : timeUntil.display}
                    </div>
                    <div class="countdown-label">
                        ${isEnded ? 'Latest completed Raid Weekend' : isActive ? 'Time Remaining' : 'Starts In'}
                    </div>
                </div>
                ${event.startDate && event.endDate ? `
                    <div class="event-date">${event.startDate.toLocaleDateString('en-GB')} - ${event.endDate.toLocaleDateString('en-GB')}</div>
                ` : ''}
                
                ${progress !== null ? `
                    <div class="event-progress">
                        <div class="progress-bar">
                            <div class="progress-fill" style="width: ${progress}%; background-color: ${event.color}"></div>
                        </div>
                        <div class="progress-text">${Math.round(progress)}% Complete</div>
                    </div>
                ` : ''}
                
                <div class="event-actions">
                    <button class="event-btn reminder" onclick="eventsTracker.toggleReminder('${event.id}')" title="Toggle Reminder">
                        🔔
                    </button>
                    <button class="event-btn details" onclick="eventsTracker.showEventDetails('${event.id}')" title="Event Details">
                        ℹ️
                    </button>
                    <button class="event-btn calendar" onclick="eventsTracker.addToCalendar('${event.id}')" title="Add to Calendar">
                        📅
                    </button>
                </div>
            </div>
        `;
    }

    /**
     * Generate compact events widget for dashboard
     * @returns {string} HTML string
     */
    generateEventsWidget() {
        const upcomingEvents = Array.from(this.events.values())
            .filter(event => !this.isEventActive(event) && event.raidStatus !== 'ended')
            .sort((a, b) => new Date(a.nextOccurrence) - new Date(b.nextOccurrence))
            .slice(0, 3);
            
        const activeEvents = Array.from(this.events.values())
            .filter(event => this.isEventActive(event));
            
        return `
            <div class="events-widget">
                <div class="widget-header">
                    <div class="widget-title">📅 Upcoming Events</div>
                    <button class="widget-expand" onclick="eventsTracker.showFullView()" title="View All Events">
                        ↗️
                    </button>
                </div>
                
                ${activeEvents.length > 0 ? `
                    <div class="active-events">
                        <div class="section-title">🔴 Active Now</div>
                        ${activeEvents.slice(0, 2).map(event => this.generateCompactEventCard(event, true)).join('')}
                    </div>
                ` : ''}
                
                <div class="upcoming-events">
                    <div class="section-title">⏰ Coming Up</div>
                    ${upcomingEvents.length > 0 ? 
                        upcomingEvents.map(event => this.generateCompactEventCard(event, false)).join('') :
                        '<div class="no-events">No official season dates are available.</div>'
                    }
                </div>
            </div>
        `;
    }

    /**
     * Generate compact event card for widget
     * @param {Object} event - Event object
     * @param {boolean} isActive - Is event currently active
     * @returns {string} HTML string
     */
    generateCompactEventCard(event, isActive) {
        const timeUntil = this.getTimeUntilEvent(event);
        
        return `
            <div class="compact-event-card ${isActive ? 'active' : ''}" onclick="eventsTracker.showEventDetails('${event.id}')">
                <div class="compact-icon" style="background-color: ${event.color}20; color: ${event.color}">
                    ${event.icon}
                </div>
                <div class="compact-info">
                    <div class="compact-name">${event.name}</div>
                    <div class="compact-time">${timeUntil.short}</div>
                </div>
                <div class="compact-arrow">›</div>
            </div>
        `;
    }

    /*
    =============================================================================
    TIME & DATE UTILITIES
    =============================================================================
    */

    /**
     * Get time until event starts or ends
     * @param {Object} event - Event object
     * @returns {Object} Time information
     */
    getTimeUntilEvent(event) {
        const now = new Date();
        const eventTime = new Date(event.nextOccurrence);
        const isActive = this.isEventActive(event);
        
        let targetTime;
        if (isActive && event.duration > 0) {
            targetTime = new Date(eventTime.getTime() + event.duration);
        } else {
            targetTime = eventTime;
        }
        
        const timeDiff = targetTime.getTime() - now.getTime();
        
        if (timeDiff <= 0) {
            return {
                display: isActive ? 'Event Ended' : 'Starting Soon',
                short: '0m',
                totalSeconds: 0
            };
        }
        
        const days = Math.floor(timeDiff / (1000 * 60 * 60 * 24));
        const hours = Math.floor((timeDiff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
        const minutes = Math.floor((timeDiff % (1000 * 60 * 60)) / (1000 * 60));
        const seconds = Math.floor((timeDiff % (1000 * 60)) / 1000);
        
        let display = '';
        let short = '';
        
        if (days > 0) {
            display = `${days}d ${hours}h ${minutes}m`;
            short = `${days}d ${hours}h`;
        } else if (hours > 0) {
            display = `${hours}h ${minutes}m ${seconds}s`;
            short = `${hours}h ${minutes}m`;
        } else if (minutes > 0) {
            display = `${minutes}m ${seconds}s`;
            short = `${minutes}m`;
        } else {
            display = `${seconds}s`;
            short = `${seconds}s`;
        }
        
        return {
            display,
            short,
            totalSeconds: Math.floor(timeDiff / 1000)
        };
    }

    /**
     * Check if event is currently active
     * @param {Object} event - Event object
     * @returns {boolean} Is event active
     */
    isEventActive(event) {
        if (event.duration === 0) return false;
        
        const now = new Date();
        const eventStart = new Date(event.nextOccurrence);
        const eventEnd = new Date(eventStart.getTime() + event.duration);
        
        return now >= eventStart && now <= eventEnd;
    }

    /**
     * Get event progress percentage
     * @param {Object} event - Event object
     * @returns {number|null} Progress percentage or null if not applicable
     */
    getEventProgress(event) {
        if (!this.isEventActive(event) || event.duration === 0) {
            return null;
        }
        
        const now = new Date();
        const eventStart = new Date(event.nextOccurrence);
        const elapsed = now.getTime() - eventStart.getTime();
        const progress = (elapsed / event.duration) * 100;
        
        return Math.max(0, Math.min(100, progress));
    }

    /**
     * Get priority icon
     * @param {string} priority - Priority level
     * @returns {string} Priority icon
     */
    getPriorityIcon(priority) {
        switch (priority) {
            case 'high': return '🔴';
            case 'medium': return '🟡';
            case 'low': return '🟢';
            default: return '⚪';
        }
    }

    /*
    =============================================================================
    REAL-TIME UPDATES
    =============================================================================
    */

    /**
     * Start real-time countdown updates
     */
    startCountdownUpdates() {
        // Update every second
        this.updateInterval = setInterval(() => {
            this.updateCountdowns();
            this.checkReminders();
        }, 1000);
        
        console.log('Events tracker countdown updates started');
    }

    /**
     * Stop real-time updates
     */
    stopCountdownUpdates() {
        if (this.updateInterval) {
            clearInterval(this.updateInterval);
            this.updateInterval = null;
        }
        
        console.log('Events tracker countdown updates stopped');
    }

    /**
     * Update all countdown displays
     */
    updateCountdowns() {
        document.querySelectorAll('.countdown-display').forEach(element => {
            const targetTime = element.getAttribute('data-target');
            if (!targetTime) return;
            
            const eventId = element.closest('.event-card')?.getAttribute('data-event-id');
            if (!eventId) return;
            
            const event = this.events.get(eventId);
            if (!event || event.raidStatus === 'ended') return;
            
            const timeInfo = this.getTimeUntilEvent(event);
            element.textContent = timeInfo.display;
            
            // Update compact cards too
            const compactCard = document.querySelector(`.compact-event-card[onclick*="${eventId}"] .compact-time`);
            if (compactCard) {
                compactCard.textContent = timeInfo.short;
            }
        });
    }

    /**
     * Check and trigger reminders
     */
    checkReminders() {
        const now = new Date();
        
        this.events.forEach(event => {
            if (!event.reminderTimes || !this.preferences.reminders[event.id]) {
                return;
            }
            
            const eventTime = new Date(event.nextOccurrence);
            const timeUntil = Math.floor((eventTime.getTime() - now.getTime()) / (1000 * 60));
            
            event.reminderTimes.forEach(reminderMinutes => {
                const reminderKey = `${event.id}_${reminderMinutes}`;
                
                if (timeUntil <= reminderMinutes && timeUntil > reminderMinutes - 1) {
                    if (!this.notifications.includes(reminderKey)) {
                        this.showNotification(event, reminderMinutes);
                        this.notifications.push(reminderKey);
                    }
                }
            });
        });
    }

    /*
    =============================================================================
    USER INTERACTION FUNCTIONS
    =============================================================================
    */

    /**
     * Toggle reminder for an event
     * @param {string} eventId - Event ID
     */
    toggleReminder(eventId) {
        const event = this.events.get(eventId);
        if (!event) return;
        
        const isEnabled = this.preferences.reminders[eventId];
        this.preferences.reminders[eventId] = !isEnabled;
        this.savePreferences();
        
        const button = document.querySelector(`[onclick*="toggleReminder('${eventId}')"]`);
        if (button) {
            button.style.opacity = this.preferences.reminders[eventId] ? '1' : '0.5';
        }
        
        const message = this.preferences.reminders[eventId] ? 
            `Reminders enabled for ${event.name}` : 
            `Reminders disabled for ${event.name}`;
            
        this.showToast(message);
    }

    /**
     * Show detailed event information
     * @param {string} eventId - Event ID
     */
    showEventDetails(eventId) {
        const event = this.events.get(eventId);
        if (!event) return;
        
        const timeInfo = this.getTimeUntilEvent(event);
        const isActive = this.isEventActive(event);
        const isEnded = event.raidStatus === 'ended';
        
        const details = `
Event: ${event.name}
${event.description}

Status: ${isEnded ? 'Ended' : isActive ? 'Active' : 'Upcoming'}
${isEnded ? 'Ended: ' : isActive ? 'Time Remaining: ' : 'Starts In: '}${isEnded ? event.endDate.toLocaleString('en-GB') : timeInfo.display}
Dates: ${event.startDate.toLocaleDateString('en-GB')} - ${event.endDate.toLocaleDateString('en-GB')}
Priority: ${event.priority.toUpperCase()}
Reminders: ${this.preferences.reminders[eventId] ? 'Enabled' : 'Disabled'}
        `;
        
        alert(details);
    }

    /**
     * Add event to calendar
     * @param {string} eventId - Event ID
     */
    addToCalendar(eventId) {
        const event = this.events.get(eventId);
        if (!event) return;
        
        const startTime = new Date(event.nextOccurrence);
        const endTime = event.duration > 0 ? 
            new Date(startTime.getTime() + event.duration) : 
            new Date(startTime.getTime() + 60 * 60 * 1000); // 1 hour default
            
        const googleCalendarUrl = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(event.name)}&dates=${this.formatDateForCalendar(startTime)}/${this.formatDateForCalendar(endTime)}&details=${encodeURIComponent(event.description)}`;
        
        window.open(googleCalendarUrl, '_blank');
    }

    /**
     * Format date for Google Calendar
     * @param {Date} date - Date object
     * @returns {string} Formatted date string
     */
    formatDateForCalendar(date) {
        return date.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
    }

    /**
     * Show full events view
     */
    showFullView() {
        // Open dedicated events page
        window.open('/coc/events.html', '_blank');
    }

    /*
    =============================================================================
    NOTIFICATIONS & PREFERENCES
    =============================================================================
    */

    /**
     * Show notification for an event reminder
     * @param {Object} event - Event object
     * @param {number} minutesUntil - Minutes until event
     */
    showNotification(event, minutesUntil) {
        const message = `${event.icon} ${event.name} ${minutesUntil > 60 ? 
            `in ${Math.floor(minutesUntil / 60)}h ${minutesUntil % 60}m` : 
            `in ${minutesUntil}m`}`;
            
        // Try to use browser notification if available
        if ('Notification' in window && Notification.permission === 'granted') {
            new Notification('Clash of Clans Event Reminder', {
                body: message,
                icon: event.icon
            });
        } else {
            // Fallback to toast notification
            this.showToast(message, 'info');
        }
        
        console.log('Event reminder:', message);
    }

    /**
     * Show toast notification
     * @param {string} message - Message to show
     * @param {string} type - Notification type
     */
    showToast(message, type = 'success') {
        // Use existing global notification system if available
        if (typeof showGlobalNotification === 'function') {
            showGlobalNotification(message, type);
        } else {
            // Simple fallback
            console.log(`Toast (${type}):`, message);
        }
    }

    /**
     * Request notification permission
     */
    async requestNotificationPermission() {
        if ('Notification' in window && Notification.permission === 'default') {
            const permission = await Notification.requestPermission();
            return permission === 'granted';
        }
        return Notification.permission === 'granted';
    }

    /**
     * Load user preferences
     * @returns {Object} User preferences
     */
    loadPreferences() {
        const defaultPreferences = {
            reminders: {},
            notificationsEnabled: true,
            soundEnabled: true,
            showWidget: true,
            theme: 'auto'
        };
        
        // Initialize reminders for all events
        this.events.forEach((event, eventId) => {
            defaultPreferences.reminders[eventId] = event.priority === 'high';
        });
        
        const saved = localStorage.getItem('cocEventsPreferences');
        if (saved) {
            try {
                return { ...defaultPreferences, ...JSON.parse(saved) };
            } catch (error) {
                console.warn('Failed to load events preferences:', error);
            }
        }
        
        return defaultPreferences;
    }

    /**
     * Save user preferences
     */
    savePreferences() {
        try {
            localStorage.setItem('cocEventsPreferences', JSON.stringify(this.preferences));
        } catch (error) {
            console.warn('Failed to save events preferences:', error);
        }
    }

    /*
    =============================================================================
    LIFECYCLE MANAGEMENT
    =============================================================================
    */

    /**
     * Initialize the events tracker
     */
    async initialize() {
        console.log('Initializing Events Tracker...');
        this.isLoading = true;
        try {
            await this.loadOfficialEvents();
        } catch (error) {
            this.loadError = error;
            console.error('Could not load official Clash of Clans events:', error);
        } finally {
            this.isLoading = false;
            this.isLoaded = true;
        }

        // Request notification permission
        await this.requestNotificationPermission();
        
        // Load preferences after events are initialized
        this.preferences = this.loadPreferences();
        
        // Start countdown updates
        this.startCountdownUpdates();
        
        console.log('Events Tracker initialized with', this.events.size, 'events');
    }

    /**
     * Clean up resources
     */
    cleanup() {
        this.stopCountdownUpdates();
        this.events.clear();
        this.timers.clear();
        this.notifications = [];
        console.log('Events Tracker cleaned up');
    }
}

// Create global instance
const eventsTracker = new EventsTracker();

// Auto-initialize when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => eventsTracker.initialize());
} else {
    eventsTracker.initialize();
}

// Export for use in other modules
window.EventsTracker = EventsTracker;
window.eventsTracker = eventsTracker;
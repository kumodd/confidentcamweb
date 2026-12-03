// ============================================
// QR AUTHENTICATION SERVICE
// WhatsApp-style QR login for web portal
// Polls via SECURITY DEFINER RPC (get_web_session_by_token) and
// exchanges the authenticated QR token for a real Supabase Auth JWT session.
// ============================================

class QRAuthService {
    constructor() {
        this.supabase = null;
        this.sessionToken = null;
        this.pollInterval = null;
        this._isPolling = false;
        this._isExchanging = false;
        this.onAuthenticated = null;
        this.onExpired = null;
        this.onError = null;
    }

    init() {
        this.supabase = getSupabase();
        return this;
    }

    // Generate high-entropy unique session token
    _generateToken() {
        if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
            const bytes = new Uint8Array(12);
            window.crypto.getRandomValues(bytes);
            const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
            return `cc_${Date.now()}_${hex}`;
        }
        return 'cc_' + Date.now() + '_' + Math.random().toString(36).substring(2, 15);
    }

    // ============================================
    // Create QR Session
    // ============================================

    async createSession() {
        this.sessionToken = this._generateToken();
        this._isExchanging = false;

        try {
            const { data, error } = await this.supabase
                .from('web_sessions')
                .insert({
                    session_token: this.sessionToken,
                    status: 'pending',
                    device_info: {
                        userAgent: navigator.userAgent,
                        platform: navigator.platform,
                        timestamp: new Date().toISOString()
                    }
                })
                .select()
                .single();

            if (error) throw error;

            console.log('✅ QR session created:', this.sessionToken);
            return {
                success: true,
                sessionToken: this.sessionToken,
                expiresAt: data.expires_at
            };
        } catch (error) {
            console.error('Failed to create QR session:', error);
            return { success: false, error: error.message };
        }
    }

    // ============================================
    // Generate QR Code Data
    // ============================================

    getQRData() {
        // Data to encode in QR - will be scanned by mobile app
        return JSON.stringify({
            type: 'cc_web_auth',
            token: this.sessionToken,
            origin: window.location.origin,
            timestamp: Date.now()
        });
    }

    // ============================================
    // Poll for Authentication (via get_web_session_by_token RPC)
    // ============================================

    startPolling() {
        if (this.pollInterval) {
            clearInterval(this.pollInterval);
        }

        console.log('🔄 Starting QR session polling...');

        this.pollInterval = setInterval(async () => {
            await this._checkSession();
        }, APP_CONFIG.sessionPollInterval);

        // Also check immediately
        this._checkSession();
    }

    stopPolling() {
        if (this.pollInterval) {
            clearInterval(this.pollInterval);
            this.pollInterval = null;
            console.log('⏹️ Stopped QR session polling');
        }
    }

    async _checkSession() {
        if (!this.sessionToken || this._isPolling || this._isExchanging) return;

        this._isPolling = true;
        try {
            const { data, error } = await this.supabase
                .rpc('get_web_session_by_token', { p_session_token: this.sessionToken });

            if (error) throw error;

            const sessionRow = Array.isArray(data) ? data[0] : data;
            if (!sessionRow) {
                console.log('⏰ Session no longer found (expired)');
                this.stopPolling();
                if (this.onExpired) this.onExpired();
                return;
            }

            if (sessionRow.status === 'authenticated' && sessionRow.user_id) {
                console.log('✅ Session authenticated by mobile app!');
                this._isExchanging = true;
                this.stopPolling();

                await this._handleAuthentication(sessionRow.user_id);
            } else if (sessionRow.status === 'expired' || new Date(sessionRow.expires_at) < new Date()) {
                console.log('⏰ Session expired');
                this.stopPolling();

                if (this.onExpired) {
                    this.onExpired();
                }
            }
        } catch (error) {
            console.error('Error checking session:', error);
        } finally {
            this._isPolling = false;
        }
    }

    async _handleAuthentication(userId) {
        try {
            // Exchange the one-time QR token for a real Supabase Auth JWT session
            const { data, error } = await this.supabase.functions.invoke('qr-exchange-session', {
                body: { session_token: this.sessionToken }
            });

            if (error) {
                let errMessage = 'Failed to complete QR sign-in. Please refresh QR and try again.';
                if (error.context && typeof error.context.json === 'function') {
                    try {
                        const errBody = await error.context.json();
                        errMessage = errBody?.error || errMessage;
                    } catch (_) { /* ignore */ }
                } else if (error.message) {
                    errMessage = error.message;
                }
                throw new Error(errMessage);
            }

            if (!data?.access_token || !data?.refresh_token) {
                throw new Error(data?.error || 'Authentication server returned no session tokens.');
            }

            // Establish genuine Supabase Auth session so RLS (auth.uid()) & Edge Functions work
            const { data: sessionData, error: setSessionError } = await this.supabase.auth.setSession({
                access_token: data.access_token,
                refresh_token: data.refresh_token
            });

            if (setSessionError || !sessionData?.session?.user) {
                throw new Error(setSessionError?.message || 'Failed to activate browser session.');
            }

            // Remove any legacy localStorage-only QR auth data
            localStorage.removeItem('cc_qr_auth');

            // Update authService state immediately before redirect
            if (window.authService) {
                window.authService.currentUser = sessionData.session.user;
                window.authService.isQRAuthenticated = false;
            }

            console.log('✅ Real Supabase Auth session established via QR for:', sessionData.session.user.id);

            if (this.onAuthenticated) {
                this.onAuthenticated(sessionData.session.user.id || userId);
            }
        } catch (error) {
            console.error('Error handling QR authentication:', error);
            this._isExchanging = false;
            if (this.onError) {
                this.onError(error.message || 'QR login failed. Please refresh and try again.');
            } else if (this.onExpired) {
                this.onExpired();
            }
        }
    }

    // ============================================
    // Cleanup
    // ============================================

    async cleanup() {
        this.stopPolling();
        this._isExchanging = false;
        this.sessionToken = null;
    }
}

// Create global instance
window.qrAuthService = new QRAuthService();

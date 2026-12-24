package script

import (
	"context"
	"encoding/json/v2"
	"fmt"
	"log/slog"
	"reflect"
	"strings"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
	"go.starlark.net/starlark"
)

// maxMQTTReplyBytes bounds one pub_and_get reply before JSON decoding or
// conversion to a Starlark string.
const maxMQTTReplyBytes = 1 << 20

// mqttReply carries either an accepted reply payload or a terminal reply error
// from the MQTT handler to the waiting builtin.
type mqttReply struct {
	payload []byte
	err     error
}

// pubAndGetBuiltin implements pub_and_get(topic, msg, reply_topic?, accept?).
// It publishes msg on topic and returns the first matching reply on reply_topic
// (default: topic) as a string. Both topics must be concrete and match the
// configured publish and subscribe allowlists, and accept filters JSON replies
// by top-level field values. When the topics are equal, an exact echo of msg is
// ignored. Calls are serialized to protect shared subscriptions. A reply larger
// than maxMQTTReplyBytes fails the call, and no reply within five seconds
// returns None. The script deadline also bounds broker waits. Cancellation
// prevents the next operation but cannot retract a publication already sent.
//
//nolint:gocyclo // Starlark builtin argument coercion and MQTT request validation are intentionally kept together.
func (r *Runtime) pubAndGetBuiltin(thread *starlark.Thread, _ *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
	ctx := runtimeContext(thread)
	if ctx.Err() != nil {
		return nil, ErrTimeout
	}
	select {
	case r.pubAndGetSem <- struct{}{}:
		defer func() { <-r.pubAndGetSem }()
	case <-ctx.Done():
		return nil, ErrTimeout
	}

	var topic string
	var msg string
	var replyTopic string
	var accept *starlark.Dict

	if err := starlark.UnpackArgs(
		"pub_and_get", args, kwargs,
		"topic", &topic,
		"msg", &msg,
		"reply_topic?", &replyTopic,
		"accept?", &accept,
	); err != nil {
		return nil, err
	}

	if strings.TrimSpace(replyTopic) == "" {
		replyTopic = topic
	}
	if len(r.config.MQTTPublishTopics) == 0 || len(r.config.MQTTSubscribeTopics) == 0 {
		return nil, fmt.Errorf("pub_and_get capability is not configured")
	}
	if !topicAllowed(topic, r.config.MQTTPublishTopics) {
		return nil, fmt.Errorf("publish topic is not allowed: %s", topic)
	}
	if !topicAllowed(replyTopic, r.config.MQTTSubscribeTopics) {
		return nil, fmt.Errorf("subscribe topic is not allowed: %s", replyTopic)
	}
	acceptCriteria, err := parseAcceptCriteria(ctx, accept)
	if err != nil {
		return nil, err
	}
	if ctx.Err() != nil {
		return nil, ErrTimeout
	}

	client, err := r.connectMQTT(ctx)
	if err != nil {
		return nil, err
	}

	responseCh := make(chan mqttReply, 1)
	var handler mqtt.MessageHandler = func(_ mqtt.Client, message mqtt.Message) {
		payload := message.Payload()
		if replyTopic == topic && len(payload) == len(msg) && string(payload) == msg {
			return
		}

		matches, err := responseMatchesAccept(payload, acceptCriteria)
		if err != nil {
			select {
			case responseCh <- mqttReply{err: err}:
			default:
			}
			return
		}
		if !matches {
			return
		}
		select {
		case responseCh <- mqttReply{payload: payload}:
		default:
		}
	}

	// A timed-out operation may still complete. Only reuse a clean session
	// after a confirmed unsubscribe, never after an interrupted submission.
	published := false
	defer func() {
		if published {
			err := r.mqttOperation(ctx, "unsubscribe", 2*time.Second, func() mqtt.Token {
				return client.Unsubscribe(replyTopic)
			})
			if err == nil {
				return
			}
			if ctx.Err() == nil {
				slog.Debug("MQTT unsubscribe failed", "error", err)
			}
		}
		r.discardMQTT(client)
	}()
	if err := r.mqttOperation(ctx, "subscribe", 3*time.Second, func() mqtt.Token {
		return client.Subscribe(replyTopic, 0, handler)
	}); err != nil {
		return nil, err
	}
	if err := r.mqttOperation(ctx, "publish", 3*time.Second, func() mqtt.Token {
		return client.Publish(topic, 0, false, msg)
	}); err != nil {
		return nil, err
	}
	published = true
	select {
	case response := <-responseCh:
		if response.err != nil {
			return nil, response.err
		}
		return starlark.String(string(response.payload)), nil
	case <-ctx.Done():
		return nil, ErrTimeout
	case <-time.After(5 * time.Second):
		return starlark.None, nil
	}
}

func runtimeContext(thread *starlark.Thread) context.Context {
	if thread == nil {
		return context.Background()
	}
	ctx, ok := thread.Local(runtimeContextThreadKey).(context.Context)
	if !ok || ctx == nil {
		return context.Background()
	}
	return ctx
}

// parseAcceptCriteria converts optional reply filters using bounded native
// conversion and validates top-level JSON field names. A nil dictionary means
// no filtering; conversion and key validation failures return an error.
func parseAcceptCriteria(ctx context.Context, accept *starlark.Dict) (map[string]any, error) {
	if accept == nil {
		return nil, nil
	}

	converted, err := starlarkValueToGo(ctx, accept)
	if err != nil {
		return nil, fmt.Errorf("accept criteria: %w", err)
	}
	criteria, ok := converted.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("accept criteria must be a dict")
	}
	for name := range criteria {
		if strings.TrimSpace(name) == "" || strings.ContainsAny(name, ".[]") {
			return nil, fmt.Errorf("accept keys must be non-empty top-level JSON field names")
		}
	}
	return criteria, nil
}

// responseMatchesAccept enforces the reply size ceiling and reports whether a
// reply satisfies the accept criteria. A reply larger than maxMQTTReplyBytes
// returns an error before any decoding. With no criteria every bounded reply
// matches; otherwise the reply must be a JSON object whose named top-level
// fields are all present and equal, and numeric criteria also match equal JSON
// numbers. Malformed JSON is a non-match, not an error, so the call keeps
// waiting for a valid reply.
func responseMatchesAccept(payload []byte, accept map[string]any) (bool, error) {
	if len(payload) > maxMQTTReplyBytes {
		return false, fmt.Errorf("mqtt reply payload exceeded %d-byte limit", maxMQTTReplyBytes)
	}
	if len(accept) == 0 {
		return true, nil
	}
	var input map[string]any
	if err := json.Unmarshal(payload, &input); err != nil {
		return false, nil //nolint:nilerr // Malformed replies do not match accept criteria; keep waiting for a valid reply.
	}
	for key, want := range accept {
		got, ok := input[key]
		if !ok || !acceptValuesEqual(got, want) {
			return false, nil
		}
	}
	return true, nil
}

func acceptValuesEqual(got, want any) bool {
	if reflect.DeepEqual(got, want) {
		return true
	}
	switch want := want.(type) {
	case int64:
		return numberString(got) == fmt.Sprint(want)
	case float64:
		return numberString(got) == fmt.Sprint(want)
	default:
		return false
	}
}

func numberString(value any) string {
	switch value := value.(type) {
	case float64, int64, int, uint64:
		return fmt.Sprint(value)
	default:
		return ""
	}
}

func topicAllowed(topic string, patterns []string) bool {
	for _, pattern := range patterns {
		if mqttTopicMatch(pattern, topic) {
			return true
		}
	}
	return false
}

// mqttTopicMatch matches a concrete topic against an allowlist pattern,
// supporting + for one level and a final # for remaining levels. As in the
// MQTT specification, a leading wildcard never matches a $-prefixed topic.
func mqttTopicMatch(pattern, topic string) bool {
	if pattern == "" || !mqttTopicNameIsConcrete(topic) {
		return false
	}
	patternParts := strings.Split(pattern, "/")
	topicParts := strings.Split(topic, "/")
	if strings.HasPrefix(topic, "$") && (patternParts[0] == "+" || patternParts[0] == "#") {
		return false
	}
	for i, part := range patternParts {
		if part == "#" {
			return i == len(patternParts)-1
		}
		if i >= len(topicParts) {
			return false
		}
		if part != "+" && part != topicParts[i] {
			return false
		}
	}
	return len(patternParts) == len(topicParts)
}

// mqttTopicNameIsConcrete reports whether a topic is nonempty and contains
// neither MQTT wildcard character (+ or #).
func mqttTopicNameIsConcrete(topic string) bool {
	return topic != "" && !strings.ContainsAny(topic, "+#")
}

// mqttOperation includes synchronous queueing and token completion in one
// deadline. Paho cannot cancel a blocked submission, so allow at most one
// outstanding submitter per runtime, even after its caller times out.
func (r *Runtime) mqttOperation(ctx context.Context, operation string, timeout time.Duration, submit func() mqtt.Token) error {
	if ctx.Err() != nil {
		return ErrTimeout
	}
	r.mqttSubmitting.Store(true)
	wait, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	result := make(chan error, 1)
	go func() {
		if wait.Err() != nil {
			r.mqttSubmitting.Store(false)
			return
		}
		token := submit()
		r.mqttSubmitting.Store(false)
		select {
		case <-token.Done():
			result <- token.Error()
		case <-wait.Done():
		}
	}()
	select {
	case err := <-result:
		if err != nil {
			return fmt.Errorf("%s failed: %w", operation, err)
		}
		return nil
	case <-wait.Done():
	}
	if ctx.Err() != nil {
		return ErrTimeout
	}
	return fmt.Errorf("%s timed out after %s", operation, timeout)
}

func (r *Runtime) discardMQTT(client mqtt.Client) {
	r.mqttMu.Lock()
	defer r.mqttMu.Unlock()
	if r.mqttClient == client {
		r.mqttClient = nil
		client.Disconnect(0)
	}
}

func (r *Runtime) connectMQTT(ctx context.Context) (mqtt.Client, error) {
	r.mqttMu.Lock()
	defer r.mqttMu.Unlock()

	if r.mqttClient != nil && r.mqttClient.IsConnected() {
		return r.mqttClient, nil
	}

	// A previous call is still unwinding locally. Do not count this as
	// a failed attempt to reach the broker.
	if r.mqttSubmitting.Load() {
		return nil, fmt.Errorf("previous MQTT submission still pending")
	}
	if r.mqttFailures >= maxMQTTConnectAttempts {
		return nil, fmt.Errorf("mqtt connect circuit open: %d consecutive failures, skipping until next poll cycle", r.mqttFailures)
	}

	opts := mqtt.NewClientOptions()
	opts.AddBroker(r.config.MQTTBroker)
	opts.SetAutoReconnect(false)
	opts.SetConnectTimeout(5 * time.Second)
	opts.SetWriteTimeout(3 * time.Second)
	opts.SetClientID(fmt.Sprintf("nixstasis-stary-%d-%d", time.Now().UnixNano(), r.mqttSeq.Add(1)))

	client := mqtt.NewClient(opts)
	if ctx.Err() != nil {
		return nil, ErrTimeout
	}
	if err := r.mqttOperation(ctx, "mqtt connect", 5*time.Second, client.Connect); err != nil {
		client.Disconnect(0)
		if ctx.Err() == nil {
			r.mqttFailures++
		}
		return nil, err
	}

	r.mqttFailures = 0
	r.mqttClient = client
	return client, nil
}

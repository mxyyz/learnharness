# Spec Delta

## Purpose

Choosing and running the speech-to-text backend for dictation: resolving between Deepgram and a user-configured OpenAI-transcriptions-compatible custom endpoint (such as a local llama.cpp server), configuring and authorizing that endpoint, and transcribing a dictation run through it in one batch request.

## ADDED Requirements

### Requirement: Dictation provider resolution
The app SHALL resolve exactly one active dictation speech-to-text provider from configuration before a run starts. When the resolved provider is unavailable, dictation SHALL report an honest one-line reason and SHALL NOT silently fall back to another provider.

#### Scenario: Deepgram key only
- **WHEN** a Deepgram key is present and no custom endpoint is configured
- **THEN** dictation resolves to Deepgram and behaves exactly as before this change

#### Scenario: Custom endpoint only
- **WHEN** a custom endpoint is configured and no Deepgram key is present
- **THEN** dictation resolves to the custom endpoint

#### Scenario: Both present, no pin
- **WHEN** both a Deepgram key and a custom endpoint are configured and no provider pin is set
- **THEN** dictation resolves to Deepgram, preserving the behavior existing users already have

#### Scenario: Both present, pinned
- **WHEN** both providers are configured and the user has pinned a provider
- **THEN** dictation resolves to the pinned provider

#### Scenario: Nothing configured
- **WHEN** no Deepgram key is present and no custom endpoint is configured
- **THEN** dictation is unavailable and the idle state names what is missing, linking to the settings location where it can be added

#### Scenario: Pinned provider unavailable
- **WHEN** the pinned provider's key or configuration is missing
- **THEN** dictation reports that the pinned provider is unavailable with a reason naming the missing piece, and does not use the other provider

### Requirement: Custom endpoint configuration and credentials
The app SHALL store the custom endpoint's base URL as non-secret settings and its optional API key server-side only, bound to that URL and its authentication mode. A saved key SHALL NOT be forwarded to a different URL or mode without the user explicitly re-entering or re-consenting to it. The base URL SHALL be an http(s) URL and SHALL be rejected if it embeds credentials, a query string, or a fragment; private-network addresses SHALL be allowed.

#### Scenario: Valid local URL saved keyless
- **WHEN** the user saves a plain `http://localhost:<port>` base URL in keyless mode
- **THEN** the configuration is accepted and the endpoint becomes live without any key

#### Scenario: Invalid URL rejected
- **WHEN** the user saves a URL with embedded credentials, a query string, a fragment, or a non-http(s) scheme
- **THEN** the save is rejected with an error naming the rule violated and no configuration changes

#### Scenario: Key bound to its URL
- **WHEN** the endpoint URL changes while a key is saved
- **THEN** the saved key is not silently forwarded to the new URL; the user must re-enter or explicitly consent to reuse it before it is used

#### Scenario: Key never reaches the renderer
- **WHEN** the renderer reads dictation provider status or configuration
- **THEN** the response contains no key material beyond a masked identifier

### Requirement: Batch transcription through the app server
When a dictation run on the custom provider ends with its transcript kept, the app SHALL submit the run's captured audio exactly once to the configured endpoint's OpenAI-compatible transcription endpoint, routed through the app's own server, and SHALL deliver the returned transcript text to the run's destination in the same way Deepgram finals are delivered.

#### Scenario: Successful transcription
- **WHEN** the user stops a custom-provider dictation run and the endpoint returns a transcript
- **THEN** the captured audio is sent once, and the transcript is appended to the run's destination as a single delivery when the run ends

#### Scenario: Endpoint failure
- **WHEN** the endpoint returns an error, is unreachable, or returns no transcript text
- **THEN** the run ends with an error message describing the failure and nothing is appended to the destination

#### Scenario: Cancel discards
- **WHEN** the user cancels a custom-provider run or navigates away before the transcript arrives
- **THEN** the buffered audio and any in-flight request are discarded, and no transcript is appended

#### Scenario: Finish waits for delivery
- **WHEN** a submit path awaits the end of a live custom-provider run
- **THEN** the await resolves only after the transcript has been delivered to the destination, or rejects if delivery was canceled

### Requirement: Recording parity on the custom provider
While recording on the custom provider, a run SHALL present the same observable behavior as a Deepgram run: the meter is the only live feedback, and no transcript text renders until the run ends.

#### Scenario: Meter-only feedback during the run
- **WHEN** the user records a dictation run on the custom provider
- **THEN** only the meter reflects the run live and no transcript text renders until the run ends

### Requirement: Language pass-through
When the resolved provider is the custom endpoint and a non-multilingual language preference is set, the transcription request SHALL include that language; when the preference is Multilingual, the request SHALL omit the language field. Deepgram language handling SHALL be unchanged.

#### Scenario: Language included
- **WHEN** a custom-provider run ends with language preference "pl"
- **THEN** the transcription request carries language "pl"

#### Scenario: Multilingual omits the field
- **WHEN** a custom-provider run ends with the Multilingual preference
- **THEN** the transcription request carries no language field

### Requirement: Run bounds
A custom-provider dictation run SHALL be bounded in duration and request size. When a run exceeds the bound, the app SHALL stop accepting new audio for the request and inform the user honestly rather than growing the buffer or request without limit.

#### Scenario: Over-long run
- **WHEN** a run continues past the configured duration bound
- **THEN** the app ends or truncates the buffered capture at the bound and the user is informed

#### Scenario: Oversized upload rejected
- **WHEN** a transcription request would exceed the request-size bound
- **THEN** the request is refused with an error instead of being sent

### Requirement: Provider status is visible before recording
The renderer SHALL be able to read the resolved provider and its reason line while idle, so the idle dictation control accurately names the missing prerequisite (a Deepgram key, an endpoint configuration, or a pinned provider's missing piece) and links to the settings location that fixes it.

#### Scenario: Idle state names the missing prerequisite
- **WHEN** no provider is resolvable and the user views the dictation control
- **THEN** the control shows which provider prerequisite is missing and links to its settings location

#### Scenario: Configuration change takes effect without restart
- **WHEN** the user saves or removes provider configuration while the app is running
- **THEN** the next dictation start uses the newly resolved provider without an app restart

### Requirement: Endpoint transcription test
The app SHALL let the user test the configured custom endpoint's transcription path on demand from the endpoint editor. The test SHALL ride the same transcription route a real run uses, SHALL target the configured endpoint regardless of the active provider pin, and SHALL report the outcome honestly without changing any stored configuration.

#### Scenario: Test succeeds
- **WHEN** the user runs the test while the configured endpoint accepts the transcription request
- **THEN** the test reports success with the endpoint's returned transcript text, noting when the returned text is empty

#### Scenario: Test failure
- **WHEN** the configured endpoint is unreachable, has no transcription route, or rejects the request
- **THEN** the test reports the failure with the endpoint's own error, and nothing is stored or removed

#### Scenario: Unsaved edits cannot be tested
- **WHEN** the editor holds draft changes that differ from the stored configuration
- **THEN** the test is unavailable until the changes are saved, and the editor explains that the test runs the saved endpoint

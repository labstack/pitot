# Bounds for OTLP client timestamps

Status: Implemented
Date: 2026-12-01
Pull request: [#525](https://github.com/labstack/pitot/pull/525)

## Summary

Use OTLP partial success to keep healthy rows when one sender supplies an
out-of-range timestamp.

## Motivation

One device with a fast clock can advance the latest service rollup bucket by
years. Alerts then look for every service in that future window, and ordinary
retention leaves the bucket in place. A Collector often sends several devices'
data in one request. [Issue #216](https://github.com/labstack/pitot/issues/216)

## Goals and non-goals

Keep late telemetry within retention queryable, keep alert evaluation usable
after an upgrade, and give Collector operators a count of discarded items.
Client clock synchronization remains the sender’s responsibility.

## Design

Check timestamps once per item against the receipt time of its export. Accept
event times from the retention cutoff through five minutes ahead, inclusive.
An operator can configure the future tolerance independently of retention.
Zero denotes a missing timestamp. Always require timestamps to fit in finite
signed nanoseconds, including timestamps on nested events and exemplars.
Apply the retention cutoff only to the event time so a cumulative metric can
keep its original start.

Drop the containing span, log record, or metric point when a timestamp fails.
Acknowledge the export with OTLP partial success after its accepted rows are
durable. Include the rejection count and expose counts by signal and reason.
Anchor both alert windows to the latest nonfuture bucket and remove existing
rollup buckets beyond the configured tolerance during maintenance.

## Alternatives

Rejecting the whole export loses healthy devices' telemetry alongside the bad
rows. Moving an out-of-range timestamp to receipt time would create artificial
traffic and error spikes.

## Risks

Rejected data is lost. Operators who need a longer backfill window can adjust
retention before sending the export. Disabling the future tolerance exposes
rollups to dates near the end of the signed-nanosecond range, where adding a rollup interval can overflow. Edge rollups, for example,
look ahead by up to one hour.

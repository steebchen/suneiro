//! A paused task on the Mac: it never looks failed, and goes on with one message of the user, which is one paid turn.
use super::*;

/// The task stops for this reason, as the service writes it: the turn's own end, then the pause.
fn stops(fake: &mut Fake, reason: &str, end: Option<(&str, Value)>) {
    if let Some((kind, payload)) = end {
        fake.emit(kind, payload);
    }
    fake.task["pauseState"] = json!("pausing");
    fake.task["pauseReason"] = json!(reason);
    let status = fake.task["status"].clone();
    fake.emit("status", json!({"status":status,"reason":reason}));
}
fn confirmed(fake: &mut Fake, state: &str) {
    fake.task["pauseState"] = json!(state);
    if state == "paused" {
        fake.task["keptUntil"] = json!(1_800_000_000_000_i64);
    }
    let reason = if state == "paused" {
        fake.task["pauseReason"].clone()
    } else {
        json!(state)
    };
    let status = fake.task["status"].clone();
    fake.emit("status", json!({"status":status,"reason":reason}));
}
impl Chat {
    async fn go_on(&self, text: &str, key: &str) -> std::result::Result<bool, Value> {
        let sent = self
            .cloud
            .continue_task("session", text.into(), vec![], Some(key.into()))
            .await;
        sent.map_err(|e| serde_json::to_value(e.downcast_ref::<Unsent>().unwrap()).unwrap())
    }
    /// Every state that the UI was told, live.
    fn states(&self) -> Vec<Value> {
        let events = self.events.lock();
        events
            .iter()
            .map(|e| {
                if e["type"] == "cloudEvent" {
                    &e["event"]
                } else {
                    e
                }
            })
            .filter(|e| e["type"] == "sessionState")
            .map(|e| json!([e["state"], e["error"]]))
            .collect()
    }
}
async fn paused(on: bool) -> Result<Chat> {
    let chat = chat(on, "cancelled").await?;
    {
        let mut fake = chat.fake.lock();
        stops(&mut fake, "paused_at_limit", None);
        confirmed(&mut fake, "paused");
    }
    chat.look().await?;
    chat.events.lock().clear();
    Ok(chat)
}

#[tokio::test]
async fn every_pause_is_told_with_its_reason_and_at_no_moment_as_a_failure() -> Result<()> {
    let used_up = json!({"code":"task_requests_used_up","message":"This task has used its 100 model requests. Continue gives it 100 more."});
    for (status, reason, end) in [
        (
            "interrupted",
            "paused_at_limit",
            Some((
                "interrupted",
                json!({"code":"execution_allocation_expired"}),
            )),
        ),
        (
            "interrupted",
            "paused_machine_lost",
            Some(("interrupted", json!({"code":"runner_lease_expired"}))),
        ),
        (
            "failed",
            "task_requests_used_up",
            Some(("turn_failed", used_up)),
        ),
        ("idle", "task_requests_used_up", None),
        ("cancelled", "task_ended", Some(("cancelled", json!({})))),
        ("failed", "a_new_reason", None),
    ] {
        let chat = chat(true, "running").await?;
        chat.events.lock().clear();
        {
            let mut fake = chat.fake.lock();
            // The status comes first, and only the task itself says that it is a pause.
            fake.task["status"] = json!(status);
            fake.emit(
                "status",
                json!({"status":status,"reason":"execution_allocation_expired"}),
            );
            stops(&mut fake, reason, end);
        }
        chat.look().await?;
        let told = chat.pause();
        assert_eq!(told["pause"], "pausing", "{reason}");
        assert_eq!(
            (&told["reason"], &told["cause"]),
            (&json!(reason), &Value::Null)
        );
        assert_eq!(told["keptUntil"], Value::Null);
        confirmed(&mut chat.fake.lock(), "paused");
        chat.look().await?;
        let told = chat.pause();
        assert_eq!(told["pause"], "paused");
        assert_eq!(told["keptUntil"], 1_800_000_000_000_i64);
        let states = chat.states();
        assert!(
            states.iter().all(|s| *s == json!(["idle", null])),
            "{reason}: {states:?}"
        );
        assert!(!chat.cloud.is_running("session"));
    }
    Ok(())
}

#[tokio::test]
async fn a_task_without_a_pause_fails_as_before() -> Result<()> {
    let chat = chat(true, "running").await?;
    chat.events.lock().clear();
    chat.fake.lock().status("failed");
    chat.look().await?;
    assert!(chat.states().iter().all(|s| s[0] == "error"));
    assert_eq!(chat.states().len(), 2, "the event and the task");
    assert_eq!(chat.pauses(), Vec::<Value>::new());
    Ok(())
}

#[tokio::test]
async fn an_event_of_the_end_is_told_as_it_is_when_the_task_cannot_be_read() -> Result<()> {
    let chat = chat(true, "running").await?;
    chat.events.lock().clear();
    chat.fake.lock().status("failed");
    chat.fake.lock().before_read = Some(Box::new(|fake| fake.task["id"] = json!("other")));
    assert!(chat.look().await.is_err());
    assert_eq!(chat.states().len(), 1);
    assert_eq!(chat.states()[0][0], "error");
    Ok(())
}

#[tokio::test]
async fn how_the_last_turn_failed_stays_known_and_a_stop_is_no_failure() -> Result<()> {
    let failed = json!({"message":"overloaded"});
    for (end, cause) in [
        (("turn_failed", failed.clone()), json!("turn_failed")),
        (("cancelled", json!({})), Value::Null),
        (("turn_completed", json!({})), Value::Null),
    ] {
        let chat = chat(true, "running").await?;
        stops(&mut chat.fake.lock(), "task_ended", Some(end));
        chat.look().await?;
        assert_eq!(chat.pause()["cause"]["type"], cause);
    }
    Ok(())
}

#[tokio::test]
async fn files_that_are_gone_end_the_task() -> Result<()> {
    let chat = paused(true).await?;
    confirmed(&mut chat.fake.lock(), "files_gone");
    chat.look().await?;
    assert_eq!(chat.pause()["pause"], "files_gone");
    let said = chat.go_on("Continue", &new_key()).await.unwrap_err();
    assert_eq!(
        (&said["outcome"], &said["code"]),
        (&json!("refused"), &json!("files_gone"))
    );
    assert_eq!(chat.posts().len(), 0);
    Ok(())
}

#[tokio::test]
async fn continue_is_one_message_that_cannot_wait_and_the_pause_ends_with_it() -> Result<()> {
    for on in [true, false] {
        let chat = paused(on).await?;
        assert_eq!(chat.go_on("Continue", &new_key()).await, Ok(false));
        let posts = chat.posts();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0].raw_body, r#"{"prompt":"Continue"}"#);
        assert_eq!(chat.pause()["pause"], Value::Null);
        assert_eq!(chat.turns(), ["Continue"]);
    }
    Ok(())
}

#[tokio::test]
async fn another_device_was_first_so_nothing_is_sent() -> Result<()> {
    // Its turn still runs, or is over already. In both this one would be a second paid turn.
    for over in [false, true] {
        let chat = paused(true).await?;
        {
            let mut fake = chat.fake.lock();
            fake.begin("From the phone", None);
            if over {
                fake.end_turn();
            }
        }
        let said = chat.go_on("Mine", &new_key()).await.unwrap_err();
        assert_eq!(
            (&said["outcome"], &said["code"]),
            (&json!("refused"), &json!("turn_active"))
        );
        assert_eq!(chat.posts().len(), 0);
        assert_eq!(chat.turns(), ["From the phone"]);
        assert_eq!(chat.pause()["pause"], Value::Null, "the app knows it now");
    }
    Ok(())
}

#[tokio::test]
async fn another_device_was_faster_on_the_way_so_the_cloud_refuses() -> Result<()> {
    let chat = paused(true).await?;
    let fake = chat.fake.clone();
    // Right after the last look at the task.
    chat.fake.lock().way = Way::Refuse(409, "turn_active");
    let said = chat.go_on("Mine", &new_key()).await.unwrap_err();
    assert_eq!(said["code"], "turn_active");
    assert_eq!(
        chat.posts()[0].raw_body,
        r#"{"prompt":"Mine"}"#,
        "it can't wait"
    );
    assert_eq!(fake.lock().turns.len(), 0);
    // Nothing goes out again by itself.
    chat.look().await?;
    assert_eq!(chat.posts().len(), 1);
    Ok(())
}

#[tokio::test]
async fn while_the_task_stops_nothing_goes_out_and_the_reason_is_known() -> Result<()> {
    let chat = paused(true).await?;
    chat.fake.lock().task["pauseState"] = json!("pausing");
    let said = chat.go_on("Continue", &new_key()).await.unwrap_err();
    assert_eq!(said["code"], "pause_pending");
    assert_eq!(chat.posts().len(), 0);
    chat.fake.lock().task["pauseState"] = json!("paused");
    // The cloud's own refusals name their code, too.
    chat.fake.lock().way = Way::Refuse(402, "plan_limit_reached");
    let said = chat.go_on("Continue", &new_key()).await.unwrap_err();
    assert_eq!(
        (&said["code"], &said["details"]),
        (&json!("plan_limit_reached"), &json!({"allowed":5}))
    );
    Ok(())
}

#[tokio::test]
async fn a_lost_answer_to_continue_is_asked_for_and_never_sent_twice() -> Result<()> {
    let chat = paused(true).await?;
    let key = new_key();
    chat.fake.lock().way = Way::TakeSilently;
    assert_eq!(chat.go_on("Continue", &key).await, Ok(false));
    assert_eq!((chat.posts().len(), chat.turns().len()), (1, 1));
    // Lost on the way there: again under the same key, and only while the task is still paused.
    let chat = paused(true).await?;
    chat.fake.lock().way = Way::Lose;
    let said = chat.go_on("Continue", &key).await.unwrap_err();
    assert_eq!(
        (&said["outcome"], &said["operation"]),
        (&json!("unclear"), &json!(key))
    );
    chat.fake.lock().way = Way::Take;
    chat.fake.lock().begin("From the phone", None);
    let said = chat.go_on("Continue", &key).await.unwrap_err();
    assert_eq!(said["outcome"], "unclear", "it may still arrive");
    assert_eq!(chat.posts().len(), 1);
    assert_eq!(chat.turns(), ["From the phone"]);
    Ok(())
}

#[tokio::test]
async fn a_continue_that_the_cloud_broke_off_is_refused_and_the_next_one_has_its_own_key(
) -> Result<()> {
    let chat = paused(true).await?;
    chat.fake.lock().way = Way::Refuse(409, "operation_uncertain");
    let said = chat.go_on("Continue", &new_key()).await.unwrap_err();
    assert_eq!(
        (&said["outcome"], &said["code"]),
        (&json!("refused"), &json!("continue_unconfirmed"))
    );
    chat.fake.lock().way = Way::Take;
    assert_eq!(chat.go_on("Continue", &new_key()).await, Ok(false));
    assert_eq!(chat.turns(), ["Continue"]);
    Ok(())
}

/// The Mac slept: the turn's good end and the pause come in one read, and the app sends the next message of its own list.
#[tokio::test]
async fn a_message_that_goes_out_by_itself_never_goes_on_with_a_paused_task() -> Result<()> {
    for on in [true, false] {
        let chat = chat(on, "running").await?;
        {
            let mut fake = chat.fake.lock();
            fake.end_turn();
            stops(&mut fake, "paused_at_limit", None);
            confirmed(&mut fake, "paused");
        }
        chat.look().await?;
        let error = chat.send("Next in the list").await.unwrap_err();
        let said = serde_json::to_value(error.downcast_ref::<Unsent>())?;
        assert_eq!(
            (&said["outcome"], &said["code"]),
            (&json!("refused"), &json!("task_paused"))
        );
        // What Root and the phone say: they send without the user's Continue, and have none.
        assert_eq!(
            said["message"],
            "This task is paused. Open it on the Mac and press Continue."
        );
        assert_eq!((chat.posts().len(), chat.turns().len()), (0, 0));
        assert_eq!(chat.pause()["pause"], "paused");
    }
    Ok(())
}

#[tokio::test]
async fn a_question_that_ended_with_its_turn_is_told_before_its_end() -> Result<()> {
    let chat = chat(true, "running").await?;
    chat.events.lock().clear();
    {
        let mut fake = chat.fake.lock();
        fake.status("interrupted");
        fake.begin("From the phone", None);
        let request = json!({"id":"q1","kind":"question","message":"Which one?"});
        fake.emit("question", json!({"request":request}));
        fake.emit("turn_completed", json!({"stopReason":"end_turn"}));
        fake.status("idle");
    }
    chat.look().await?;
    let events = chat.events.lock().clone();
    let asked = events.iter().position(|e| e["event"]["type"] == "question");
    let closed = events
        .iter()
        .rposition(|e| e["requestId"] == "q1" && e["type"] == "questionResolved");
    assert!(asked.unwrap() < closed.unwrap());
    Ok(())
}

#[tokio::test]
async fn an_image_cannot_go_on_with_a_paused_task() -> Result<()> {
    let chat = paused(true).await?;
    let sent = chat
        .cloud
        .continue_task(
            "session",
            "Look".into(),
            vec!["/tmp/a.png".into()],
            Some(new_key()),
        )
        .await;
    let said = serde_json::to_value(sent.unwrap_err().downcast_ref::<Unsent>())?;
    assert_eq!(said["code"], "images_paused");
    assert_eq!(chat.writes(), vec![]);
    Ok(())
}

#[tokio::test]
async fn a_continue_that_could_not_start_names_its_failure() -> Result<()> {
    let chat = paused(true).await?;
    assert_eq!(chat.go_on("Continue", &new_key()).await, Ok(false));
    {
        let mut fake = chat.fake.lock();
        fake.task["status"] = json!("interrupted");
        let end =
            json!({"code":"continue_failed","message":"No machine right now. It cost nothing."});
        stops(&mut fake, "paused_at_limit", Some(("interrupted", end)));
    }
    chat.look().await?;
    let history = chat.cloud.events("session")?;
    let end = history
        .iter()
        .rev()
        .find(|e| e["type"] == "turnEnd")
        .unwrap();
    assert_eq!(end["failure"]["code"], "continue_failed");
    assert_eq!(
        end["failure"]["message"],
        "No machine right now. It cost nothing."
    );
    assert_eq!(chat.pause()["pause"], "pausing");
    Ok(())
}

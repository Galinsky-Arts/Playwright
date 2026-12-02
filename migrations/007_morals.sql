-- The Moral Bank: "moral of the story" texts. A moral is drawn on only when it fits
-- a work that is underway (see src/morals.js); most works will use none.
CREATE TABLE IF NOT EXISTS morals (
  id          BIGSERIAL PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',   -- optional short label
  body        TEXT NOT NULL,              -- the moral, exactly as given
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO morals (title, body) VALUES ('Persecution and the stars',
$moral$A man under constant persecution, not matter his nature, can only be motivated by hatred and fury until his enemies are defeated.  Only after the totally destruction of his enemies and the end of his persecution can he be motivated by his natural motivations to bring flourishing and wellbeing to all.  With liberty and justice restored, by the rightful and authorized imprisonment or death of his enemies, can he lift his eyes from the bowels of hell where his enemies now writhe and look again to the stars above.$moral$);

INSERT INTO morals (title, body) VALUES ('Scoundrels with extraordinary powers',
$moral$Sneaking scoundrels like intelligence agents and secret police who, instead of protecting the people, use their extraordinary powers for: political oppression, such as destroying the life and mind of a proponent of a political program they don't like, for example, a program to rid the world of nuclear weapons; financial gain, such as enslaving the brightest and most energetic and enthusiastic individuals who come to them with brilliant business ideas; or personal motivations like holding women in servitude so they can continue to subjugate their wives when a revolution arises such as a system that liberates women from sexual bondage; these scoundrels are the death of the community, the family, and the nation thereby.$moral$);

INSERT INTO morals (title, body) VALUES ('Star-bellied and plain-bellied',
$moral$When every star bellied sneech thinks every plain bellied sneech is a sneaking backstabbing unnacountable federal employee, and every plain bellied sneech thinks that every star bellied sneech has inherent criminal tendencies, the state has successfully divided the nation and no longer governs nby rightful democratic authority, but only by fear and mistrust. No individual needs to think that they are rotting the nation out from the inside, each can think they are just doing their job, yet their combined efforts make a united nation impossible.  Only when they are removed from the system can there be a truly united state.$moral$);

INSERT INTO morals (title, body) VALUES ('Marriage and freedom under an unaccountable state',
$moral$Monogamous marriage is incompatible with a persons freedom when two facts are true: 1) agents of the state are unaccountable to the law and seep into every pore in a persons life, working to turn every relationship and association into an asset weaponized against the person and 2) the person intends to use their freedom to fix the evils of the state.$moral$);

INSERT INTO morals (title, body) VALUES ('Perversity in darkness',
$moral$An unaccountable state that rules in total darkness will do the most perverse things it can think of, not because it is sadistic, but because the more perverse, cruel and bizzarre an act, the less likely it is to be believed.  Such a state will try to get people pregnant against their will as an economic weapon of war.  Such a state will intentionally let itself be caught doing something perverse like putting your murdered cousin into a film using deepfakes and then have a slithering coward whisper in your ear, again and again, suggestions that other media is deepfaked even when it is not so that the target will claim something is deep faked when it is provably not a deep fake and be discredited thereby.  Such a state will have a psychopath whisper death threats into your ear in a clownlike voice with wildly varying pitch that sounds like some kind of hysterical mental patient for months on end with no sleep allowed to destroy a persons mind, or repeat over and over "we're gonna kill your family" through manipulation of a persons perception of such music.  Such a state will do every horror and perverse act that it can get away with in darkness and in the most perverse ways possible so that anyone who seeks justice will remain unbelieved., be labeled insane, and easily locked in a mental institution where they can be drugged against their will and under coercion as to fully destroy their remaining mental capacities.$moral$);

INSERT INTO morals (title, body) VALUES ('Purging by law, not by revolution',
$moral$From time to time, the evil that accrues in unaccountable states, such as police states, like America, must be purged from a nations government.  If it is purged by violent revolution, it will have to be purged again on short order.  If it is purged by a correction of the DNA that allowed such a cancer to grow - by correcting the laws of the nation - the nation will thrive long in prosperity before another purge is required.$moral$);

INSERT INTO morals (title, body) VALUES ('A democracy only briefly',
$moral$America was a democracy only briefly.  It became a totalitarian police state as one freedom at a time was violated without redress, as the intelligence agencies slowly found more and more reliable ways to undermine the nations laws and cement their reign in darkness.$moral$);
